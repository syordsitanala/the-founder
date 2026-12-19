/**
 * ============================================================
 * deepseekService.js — DeepSeek AI Integration (Primary Provider)
 * ============================================================
 * Menangani seluruh komunikasi ke DeepSeek API (OpenAI-compatible)
 * menggantikan Vertex AI Model Garden:
 *   - Chat & Reasoning non-streaming (/chat/completions)
 *   - Chat Streaming SSE (/chat/completions dengan stream: true)
 *   - Konverter otomatis format payload Gemini/Vertex ⇄ DeepSeek
 * ============================================================
 */

import axios from 'axios';
import logger from '../utils/logger.js';

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-chat';

let lastDeepSeekUsage = null;
const usageHistory = [];

export function getLastDeepSeekUsage() {
  return lastDeepSeekUsage;
}

export function getDeepSeekUsageHistory() {
  return [...usageHistory];
}

export function clearDeepSeekUsageHistory() {
  usageHistory.length = 0;
  lastDeepSeekUsage = null;
}

/**
 * Mengambil konfigurasi DeepSeek dari environment variables.
 * Mendukung DEEPSEEK_NAME / DEEPSEEK_KEY_NAME dan DEEPSEEK_API_KEY / DEEPSEEK_AUTH_KEY.
 *
 * @param {string|null} [modelOverride=null]
 * @returns {{ apiKey: string, keyName: string, model: string, baseUrl: string, endpointUrl: string }}
 */
export function getDeepSeekConfig(modelOverride = null) {
  const apiKey = (
    process.env.DEEPSEEK_API_KEY ||
    process.env.DEEPSEEK_AUTH_KEY ||
    ''
  ).trim();

  const keyName = (
    process.env.DEEPSEEK_NAME ||
    process.env.DEEPSEEK_KEY_NAME ||
    ''
  ).trim();

  const baseUrl = (
    process.env.DEEPSEEK_BASE_URL ||
    DEFAULT_BASE_URL
  ).trim().replace(/\/+$/, '');

  // Jika user mengisi nama model di DEEPSEEK_MODEL atau mengisi 'deepseek-chat'/'deepseek-reasoner' di DEEPSEEK_NAME
  const envModel = (process.env.DEEPSEEK_MODEL || '').trim();
  const nameLooksLikeModel = /^deepseek-(chat|reasoner|coder|v\d)/i.test(keyName);
  const configuredDefaultModel = envModel || (nameLooksLikeModel ? keyName : DEFAULT_MODEL);

  let model = configuredDefaultModel;
  if (modelOverride && typeof modelOverride === 'string') {
    const clean = modelOverride.replace(/^vertex:/i, '').replace(/^deepseek:/i, '').trim();
    if (clean === 'deepseek-reasoner' || clean === 'reasoner' || clean === 'r1') {
      model = 'deepseek-reasoner';
    } else if (clean === 'deepseek-chat' || clean === 'deepseek-v3') {
      model = 'deepseek-chat';
    } else if (clean.startsWith('deepseek-')) {
      model = clean;
    } else {
      // Semua model Vertex / Gemini / Claude diarahkan ke model DeepSeek aktif
      model = configuredDefaultModel;
    }
  }

  return {
    apiKey,
    keyName,
    model,
    baseUrl,
    endpointUrl: `${baseUrl}/chat/completions`
  };
}

/**
 * Mengonversi format pesan bergaya Gemini ({ role: 'user'|'model', parts: [...] })
 * atau string tunggal ke format standar DeepSeek / OpenAI Messages API
 * ([{ role: 'system'|'user'|'assistant', content: '...' }]).
 *
 * @param {Array<Object>|string} contents
 * @param {string|null} [systemInstructionText=null]
 * @returns {Array<{ role: string, content: string }>}
 */
export function convertGeminiContentsToDeepSeekMessages(contents, systemInstructionText = null) {
  const messages = [];

  if (systemInstructionText && typeof systemInstructionText === 'string' && systemInstructionText.trim()) {
    messages.push({
      role: 'system',
      content: systemInstructionText.trim()
    });
  }

  if (typeof contents === 'string') {
    messages.push({
      role: 'user',
      content: contents.trim() || 'Halo!'
    });
    return messages;
  }

  if (!Array.isArray(contents) || contents.length === 0) {
    messages.push({
      role: 'user',
      content: 'Halo!'
    });
    return messages;
  }

  for (const item of contents) {
    if (!item) continue;

    if (item.role === 'system' && typeof item.content === 'string') {
      messages.push({ role: 'system', content: item.content });
      continue;
    }

    const role = (item.role === 'model' || item.role === 'assistant') ? 'assistant' : 'user';
    const textChunks = [];
    let mediaCount = 0;

    if (Array.isArray(item.parts)) {
      for (const part of item.parts) {
        if (!part) continue;
        if (typeof part.text === 'string' && part.text.trim()) {
          textChunks.push(part.text.trim());
        } else if (part.inlineData && part.inlineData.data) {
          mediaCount++;
        }
      }
    } else if (typeof item.content === 'string' && item.content.trim()) {
      textChunks.push(item.content.trim());
    } else if (Array.isArray(item.content)) {
      for (const c of item.content) {
        if (typeof c === 'string') textChunks.push(c);
        else if (c?.type === 'text' && c.text) textChunks.push(c.text);
        else if (c?.type === 'image' || c?.type === 'image_url') mediaCount++;
      }
    } else if (typeof item.text === 'string' && item.text.trim()) {
      textChunks.push(item.text.trim());
    }

    if (textChunks.length === 0 && mediaCount > 0) {
      textChunks.push(`[Pengguna melampirkan ${mediaCount} file media]`);
    }

    const combined = textChunks.join('\n\n').trim();
    if (combined) {
      messages.push({ role, content: combined });
    }
  }

  // Pastikan ada minimal 1 pesan user
  if (!messages.some((m) => m.role === 'user')) {
    messages.push({ role: 'user', content: 'Halo!' });
  }

  return messages;
}

/**
 * Memanggil DeepSeek Chat Completions API (non-streaming).
 *
 * @param {Array<Object>|string} contents - Array pesan Gemini/OpenAI atau string prompt
 * @param {string|null} [systemInstructionText=null] - System prompt
 * @param {Object} [options={}]
 * @param {string} [options.modelId]
 * @param {number} [options.temperature=0.5]
 * @param {number} [options.maxTokens=4096]
 * @param {number} [options.timeout=90000]
 * @param {boolean} [options.jsonMode=false]
 * @param {boolean} [options.throwOnError=false]
 * @returns {Promise<string>}
 */
export async function callDeepSeekApi(contents, systemInstructionText = null, options = {}) {
  const {
    modelId = null,
    temperature = 0.5,
    maxTokens = 4096,
    timeout = 90000,
    jsonMode = false,
    throwOnError = false
  } = options;

  try {
    const { apiKey, keyName, model, endpointUrl } = getDeepSeekConfig(modelId);

    if (!apiKey) {
      const msg = 'DEEPSEEK_API_KEY belum diatur di file .env.';
      if (throwOnError) throw new Error(msg);
      return `⚠️ ${msg}`;
    }

    const messages = convertGeminiContentsToDeepSeekMessages(contents, systemInstructionText);

    const payload = {
      model,
      messages,
      max_tokens: maxTokens,
      stream: false
    };

    // deepseek-reasoner tidak menerima parameter temperature/top_p pada beberapa versi API
    if (model !== 'deepseek-reasoner') {
      payload.temperature = temperature;
    }

    if (jsonMode && model !== 'deepseek-reasoner') {
      payload.response_format = { type: 'json_object' };
    }

    logger.info(
      `🚀 [DeepSeek AI] Mengirim request ke ${model}${keyName ? ` (Key: ${keyName})` : ''}...`
    );

    const response = await axios.post(endpointUrl, payload, {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      timeout,
      validateStatus: () => true
    });

    if (response.status !== 200) {
      const detail = typeof response.data === 'object'
        ? (response.data?.error?.message || JSON.stringify(response.data).substring(0, 250))
        : String(response.data).substring(0, 250);
      logger.error(`❌ [DeepSeek AI] HTTP ${response.status}: ${detail}`);
      if (throwOnError) {
        const err = new Error(`DeepSeek ${response.status}: ${detail}`);
        err.status = response.status;
        err.detail = detail;
        throw err;
      }
      return `⚠️ Error DeepSeek (${response.status}): ${detail}`;
    }

    const choice = response.data?.choices?.[0];
    const content = choice?.message?.content || choice?.message?.reasoning_content || '';

    const usage = response.data?.usage || {};
    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    const totalTokens = usage.total_tokens || (promptTokens + completionTokens);
    const cacheHitTokens = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
    const cacheMissTokens = usage.prompt_cache_miss_tokens ?? Math.max(0, promptTokens - cacheHitTokens);

    // Tarif resmi DeepSeek-V3 (deepseek-chat):
    // Standard: $0.27 / 1M input miss, $0.07 / 1M input hit, $1.10 / 1M output
    const costStandardUsd =
      (cacheMissTokens * 0.27 + cacheHitTokens * 0.07 + completionTokens * 1.10) / 1_000_000;
    const costOffPeakUsd = costStandardUsd * 0.5;

    lastDeepSeekUsage = {
      model: response.data?.model || model,
      keyName: keyName || null,
      promptTokens,
      cacheHitTokens,
      cacheMissTokens,
      completionTokens,
      totalTokens,
      costStandardUsd,
      costOffPeakUsd,
      timestamp: new Date().toISOString()
    };
    usageHistory.push(lastDeepSeekUsage);
    if (usageHistory.length > 100) usageHistory.shift();

    logger.info(
      `✅ [DeepSeek AI] Sukses (${lastDeepSeekUsage.model}) — Tokens: ${promptTokens} in (${cacheHitTokens} hit / ${cacheMissTokens} miss) + ${completionTokens} out = ${totalTokens} total | Est. Cost: $${costStandardUsd.toFixed(6)}`
    );

    if (!content || !content.trim()) {
      const reason = choice?.finish_reason || 'respons kosong';
      if (throwOnError) {
        throw new Error(`DeepSeek tidak mengembalikan teks (${reason})`);
      }
      return `⚠️ Respons DeepSeek kosong (${reason})`;
    }

    return content.trim();
  } catch (error) {
    logger.error(`❌ [DeepSeek AI] Exception: ${error.message}`);
    if (throwOnError) throw error;
    return `❌ Error DeepSeek: ${error.message}`;
  }
}

/**
 * Memanggil DeepSeek Chat Completions API dalam mode streaming SSE (stream: true).
 *
 * @param {Array<Object>|string} contents
 * @param {string|null} [systemInstructionText=null]
 * @param {Object} [options={}]
 * @returns {Promise<import('axios').AxiosResponse>}
 */
export async function streamDeepSeekApi(contents, systemInstructionText = null, options = {}) {
  const {
    modelId = null,
    temperature = 0.7,
    maxTokens = 4096,
    signal = undefined
  } = options;

  const { apiKey, keyName, model, endpointUrl } = getDeepSeekConfig(modelId);

  if (!apiKey) {
    throw new Error('DEEPSEEK_API_KEY belum diatur di file .env.');
  }

  const messages = convertGeminiContentsToDeepSeekMessages(contents, systemInstructionText);

  const payload = {
    model,
    messages,
    max_tokens: maxTokens,
    stream: true
  };

  if (model !== 'deepseek-reasoner') {
    payload.temperature = temperature;
  }

  logger.info(
    `⚡ [DeepSeek Stream] Memulai streaming (${model}${keyName ? ` | Key: ${keyName}` : ''})...`
  );

  return await axios.post(endpointUrl, payload, {
    responseType: 'stream',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    signal,
    validateStatus: () => true
  });
}

export default {
  getDeepSeekConfig,
  convertGeminiContentsToDeepSeekMessages,
  callDeepSeekApi,
  streamDeepSeekApi,
  getLastDeepSeekUsage,
  getDeepSeekUsageHistory,
  clearDeepSeekUsageHistory
};
