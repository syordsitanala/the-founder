/**
 * ============================================================
 * claudeService.js — Anthropic Claude Fable on Vertex AI Integration
 * ============================================================
 * Menangani komunikasi langsung ke model Anthropic Claude
 * (khususnya Claude Fable 5.1) yang di-deploy di Google Cloud Vertex AI:
 *   - Chat standard via :rawPredict
 *   - Streaming SSE via :streamRawPredict
 *   - Konverter payload Gemini ⇄ Anthropic Messages API
 * ============================================================
 */

import axios from 'axios';
import { getSecrets } from '../config/appConfig.js';
import { getVertexAccessToken } from './geminiService.js';
import logger from '../utils/logger.js';

/**
 * Mengonversi struktur pesan bergaya Gemini ({ role: 'user'|'model', parts: [...] })
 * ke standar Anthropic Messages API ({ role: 'user'|'assistant', content: [...] }).
 *
 * @param {Array<Object>} contents - Format pesan Gemini
 * @returns {Array<Object>} Format pesan Anthropic
 */
export function convertGeminiContentsToClaudeMessages(contents) {
  if (!Array.isArray(contents) || contents.length === 0) {
    return [{ role: 'user', content: [{ type: 'text', text: 'Halo!' }] }];
  }

  const rawMessages = [];

  for (const item of contents) {
    const role = (item.role === 'model' || item.role === 'assistant') ? 'assistant' : 'user';
    const content = [];

    if (Array.isArray(item.parts)) {
      for (const part of item.parts) {
        if (part.text && typeof part.text === 'string' && part.text.trim()) {
          content.push({
            type: 'text',
            text: part.text
          });
        }

        // Multimodal image handling
        if (part.inlineData && part.inlineData.data) {
          content.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: part.inlineData.mimeType || 'image/jpeg',
              data: part.inlineData.data
            }
          });
        }
      }
    } else if (typeof item.content === 'string') {
      content.push({ type: 'text', text: item.content });
    } else if (Array.isArray(item.content)) {
      content.push(...item.content);
    }

    if (content.length > 0) {
      rawMessages.push({ role, content });
    }
  }

  if (rawMessages.length === 0) {
    return [{ role: 'user', content: [{ type: 'text', text: 'Halo!' }] }];
  }

  // Normalisasi Anthropic:
  // 1. Pesan pertama WAJIB bernilai role: 'user'
  // 2. Roles harus berselang-seling (user -> assistant -> user). Pesan berurutan dengan role sama disatukan.
  const normalizedMessages = [];

  for (const msg of rawMessages) {
    if (normalizedMessages.length === 0) {
      if (msg.role !== 'user') {
        normalizedMessages.push({
          role: 'user',
          content: [{ type: 'text', text: '[Lanjutan Percakapan]' }]
        });
      }
      normalizedMessages.push(msg);
    } else {
      const prevMsg = normalizedMessages[normalizedMessages.length - 1];
      if (prevMsg.role === msg.role) {
        // Gabungkan content jika role sama
        prevMsg.content = prevMsg.content.concat(msg.content);
      } else {
        normalizedMessages.push(msg);
      }
    }
  }

  return normalizedMessages;
}

/**
 * Mengambil konfigurasi URL endpoint dan Bearer Token untuk Anthropic di Vertex AI.
 *
 * @param {string|null} modelIdOverride
 * @returns {Promise<{ endpointUrl: string, token: string, modelId: string }>}
 */
export async function getClaudeVertexConfig(modelIdOverride = null) {
  const { vertexProjectId, vertexLocation, claudeModelId, claudeOpusModelId } = getSecrets();
  const token = await getVertexAccessToken();

  let modelId = modelIdOverride || claudeModelId || 'claude-opus-5';
  if (modelIdOverride) {
    if (modelIdOverride.startsWith('vertex:')) {
      modelId = modelIdOverride.replace('vertex:', '');
    } else if (modelIdOverride === 'opus') {
      modelId = claudeOpusModelId || 'claude-opus-5';
    } else if (modelIdOverride === 'fable') {
      modelId = 'claude-fable-5-1';
    } else if (modelIdOverride === 'sonnet') {
      modelId = 'claude-3-7-sonnet';
    } else if (modelIdOverride === 'haiku') {
      modelId = 'claude-3-5-haiku';
    } else {
      modelId = modelIdOverride;
    }
  }

  const projectId = vertexProjectId || 'terunaconnectbot-503815';
  const location = process.env.CLAUDE_LOCATION || (vertexLocation === 'us-central1' ? 'global' : (vertexLocation || 'global'));

  const host = (location === 'global')
    ? 'aiplatform.googleapis.com'
    : `${location}-aiplatform.googleapis.com`;

  const baseUrl = `https://${host}/v1/projects/${projectId}/locations/${location}/publishers/anthropic/models/${modelId}`;

  return {
    baseUrl,
    token,
    modelId,
    projectId,
    location
  };
}

/**
 * Memanggil Anthropic Claude (Opus 5 / Fable 5.1) di Vertex AI untuk pembuatan teks / nalar.
 *
 * @param {Array<Object>} contents - Array dari objek pesan (bisa format Gemini atau Anthropic)
 * @param {string|null} systemInstructionText - Instruksi sistem
 * @param {Object} options - Konfigurasi tambahan (maxTokens, temperature, modelId)
 * @returns {Promise<string>} Hasil teks respons dari Claude
 */
export async function callClaudeApi(contents, systemInstructionText = null, options = {}) {
  try {
    const { baseUrl, token, modelId } = await getClaudeVertexConfig(options.modelId);
    const messages = convertGeminiContentsToClaudeMessages(contents);

    const payload = {
      anthropic_version: 'vertex-2023-10-16',
      messages,
      max_tokens: options.maxTokens || 4096,
      temperature: options.temperature ?? 0.5,
    };

    if (systemInstructionText && typeof systemInstructionText === 'string') {
      payload.system = systemInstructionText;
    }

    const apiUrl = `${baseUrl}:rawPredict`;
    logger.info(`✨ [Claude AI] Mengirim request ke Vertex AI (${modelId})...`);

    const response = await axios.post(apiUrl, payload, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Authorization': `Bearer ${token}`
      },
      validateStatus: () => true,
      timeout: options.timeout || 45000
    });

    if (response.status !== 200) {
      const errorMsg = JSON.stringify(response.data).substring(0, 200);
      logger.error(`❌ [Claude AI] Error (${response.status}): ${errorMsg}`);
      return `⚠️ Error Claude Vertex (${response.status}): ${errorMsg}`;
    }

    const data = response.data;
    if (data.content && Array.isArray(data.content)) {
      const text = data.content
        .filter(c => c.type === 'text')
        .map(c => c.text)
        .join('');
      return text.trim();
    }

    return `⚠️ Respons Claude kosong/tidak dikenali: ${JSON.stringify(data).substring(0, 100)}`;
  } catch (error) {
    logger.error(`❌ [Claude AI] Exception: ${error.message}`);
    return `❌ Error Script Claude: ${error.message}`;
  }
}

/**
 * Memanggil streaming API untuk Anthropic Claude di Vertex AI (:streamRawPredict).
 *
 * @param {Array<Object>} contents
 * @param {string|null} systemInstructionText
 * @param {Object} options
 * @returns {Promise<import('axios').AxiosResponse>}
 */
export async function streamClaudeApi(contents, systemInstructionText = null, options = {}) {
  const { baseUrl, token } = await getClaudeVertexConfig(options.modelId);
  const messages = convertGeminiContentsToClaudeMessages(contents);

  const payload = {
    anthropic_version: 'vertex-2023-10-16',
    messages,
    max_tokens: options.maxTokens || 4096,
    temperature: options.temperature ?? 0.5,
    stream: true
  };

  if (systemInstructionText) {
    payload.system = systemInstructionText;
  }

  const apiUrl = `${baseUrl}:streamRawPredict`;

  return await axios.post(apiUrl, payload, {
    responseType: 'stream',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Authorization': `Bearer ${token}`
    },
    signal: options.signal,
    validateStatus: () => true
  });
}
