/**
 * ============================================================
 * geminiService.js — Google Gemini / Vertex AI (yang dipakai The Founder)
 * ============================================================
 * Versi ramping dari hub lama: hanya fungsi yang dipakai modul Founder.
 *   - getVertexAccessToken  (founderService, morningBriefingService, claudeService, founderImageService)
 *   - getApiConfig          (goldAnalysisService)
 *   - callGeminiApi         (telegramBotDispatcher; DeepSeek / Claude / Gemini)
 *   - callVertexWithSearch  (goldAnalysisService)
 *   - generateEmbedding     (founderService)
 * Jalur chatbot WhatsApp, media, PDF, dan persona gereja tidak ikut.
 * ============================================================
 */

import axios from 'axios';
import { getSecrets } from '../config/appConfig.js';
import { GoogleAuth } from 'google-auth-library';
import { callDeepSeekApi } from './deepseekService.js';
import logger from '../utils/logger.js';



const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

let vertexAuthClient = null;

export async function getVertexAccessToken() {
  if (!vertexAuthClient) {
    const auth = new GoogleAuth({
      scopes: 'https://www.googleapis.com/auth/cloud-platform',
    });
    vertexAuthClient = await auth.getClient();
  }
  const tokenResponse = await vertexAuthClient.getAccessToken();
  return tokenResponse.token;
}

export async function getApiConfig(modelId, isEmbedding = false, forceProvider = null) {
  const { geminiApiKey, aiProvider: configProvider, vertexLocation, vertexProjectId } = getSecrets();
  const aiProvider = forceProvider || configProvider;

  if (aiProvider === 'vertex') {
    const token = await getVertexAccessToken();

    let vertexModel = modelId;
    if (modelId === 'gemini-3.8-flash' || modelId.includes('3.8-flash')) {
      vertexModel = 'gemini-3.8-flash';
    } else if (modelId === 'gemini-flash-latest' || modelId === 'gemini-flash' || modelId.includes('flash-latest') || modelId === 'gemini-2.0-flash') {
      vertexModel = 'gemini-3.8-flash';
    } else if (modelId === 'gemini-pro-latest' || modelId === 'gemini-pro' || modelId === 'gemini-3.1-pro' || modelId === 'gemini-2.5-pro') {
      vertexModel = 'gemini-3.1-pro-preview';
    }

    const action = isEmbedding ? 'predict' : 'generateContent';
    // Khusus embedding, gunakan us-central1 jika endpoint global belum melayani embedding predict
    const targetLoc = (isEmbedding && vertexLocation === 'global') ? 'us-central1' : vertexLocation;
    const host = (targetLoc === 'global') ? 'aiplatform.googleapis.com' : `${targetLoc}-aiplatform.googleapis.com`;
    const apiUrl = `https://${host}/v1/projects/${vertexProjectId}/locations/${targetLoc}/publishers/google/models/${vertexModel}:${action}`;

    return {
      apiUrl,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      isVertex: true
    };
  } else {
    if (!geminiApiKey) {
      throw new Error('API Key belum diatur di environment variables.');
    }
    let geminiModel = modelId;
    if (modelId === 'text-embedding-004') geminiModel = 'gemini-embedding-001';
    if (modelId === 'gemini-flash-latest' || modelId === 'gemini-2.0-flash') geminiModel = 'gemini-3.7-flash';

    const action = isEmbedding ? 'embedContent' : 'generateContent';
    const apiUrl = `${GEMINI_BASE_URL}/${geminiModel}:${action}?key=${geminiApiKey}`;
    return {
      apiUrl,
      headers: { 'Content-Type': 'application/json' },
      isVertex: false
    };
  }
}


/**
 * Memanggil Gemini API (Flash model) untuk generate teks.
 *
 * @param {Array<Object>} contents - Array dari objek { role, parts: [{ text }] }
 * @param {string|null} systemInstructionText - Instruksi sistem (kepribadian)
 * @returns {Promise<string>} Jawaban dari Gemini atau pesan error
 */
export async function callGeminiApi(contents, systemInstructionText = null, providerOverride = null) {
  try {
    const { usingClaude, aiProvider } = getSecrets();

    if (aiProvider === 'deepseek' || providerOverride === 'deepseek') {
      return await callDeepSeekApi(contents, systemInstructionText);
    }

    const isClaudeMode = providerOverride === 'claude' || (usingClaude && providerOverride !== 'gemini' && providerOverride !== 'vertex_explicit');

    if (isClaudeMode) {
      try {
        const { callClaudeApi } = await import('./claudeService.js');
        const claudeRes = await callClaudeApi(contents, systemInstructionText);
        if (claudeRes && !claudeRes.startsWith('⚠️') && !claudeRes.startsWith('❌')) {
          return claudeRes;
        }
        logger.warn(`⚠️ Claude Fable respons bermasalah: "${claudeRes}". Melakukan fallback otomatis ke Gemini...`);
      } catch (claudeErr) {
        logger.error(`❌ Claude Fable error: ${claudeErr.message}, fallback ke Gemini.`);
      }
    }

    const { apiUrl, headers, isVertex } = await getApiConfig('gemini-flash-latest', false, providerOverride === 'claude' ? null : providerOverride);

    const payload = { contents };
    if (systemInstructionText) {
      payload.systemInstruction = {
        parts: [{ text: systemInstructionText }]
      };
    }

    const response = await axios.post(apiUrl, payload, {
      headers,
      validateStatus: () => true,
    });

    // TUKANG LAPOR 1: Kalau kena limit (429) atau error server (500)
    if (response.status !== 200) {
      const detail = JSON.stringify(response.data).substring(0, 150);
      return `⚠️ Error Google (${response.status}): ${detail}`;
    }

    const json = response.data;

    // TUKANG LAPOR 2: Cek apakah ada jawaban, atau diblokir filter keamanan
    if (json.candidates && json.candidates.length > 0) {
      if (json.candidates[0].content && json.candidates[0].content.parts) {
        return json.candidates[0].content.parts[0].text.trim();
      } else if (json.candidates[0].finishReason) {
        return `⚠️ Oops, pesannya ditolak oleh sistem keamanan AI Google. Alasan: ${json.candidates[0].finishReason}`;
      }
    }

    // TUKANG LAPOR 3: Respons API berubah/aneh
    const detail = JSON.stringify(json).substring(0, 100);
    return `⚠️ Bingung baca JSON-nya: ${detail}`;

  } catch (error) {
    return `❌ Error Script Lokal: ${error.message}`;
  }
}


/**
 * Memanggil Vertex AI dengan Google Search grounding.
 *
 * Format tool grounding berbeda antar generasi model:
 *   • Model baru (Gemini 2.5+ / 3.x) → `googleSearch`
 *   • Model lama                     → `googleSearchRetrieval`
 * Memakai format yang salah menghasilkan HTTP 400. Fungsi ini mencoba format
 * baru lebih dulu lalu mundur ke format lama bila ditolak, sehingga seluruh
 * pemanggil cukup bergantung pada satu tempat ini.
 *
 * @param {string} promptText
 * @param {string|null} systemInstructionText
 * @param {Object} [options]
 * @param {string} [options.modelId]
 * @param {number} [options.temperature]
 * @param {number} [options.timeout]
 * @returns {Promise<string>} Teks jawaban model
 * @throws {Error} Bila Vertex menolak atau model tidak mengembalikan teks
 */
export async function callVertexWithSearch(promptText, systemInstructionText = null, options = {}) {
  const {
    modelId = 'gemini-3.1-pro-preview',
    temperature = 0.4,
    timeout = 120000
  } = options;

  const { aiProvider } = getSecrets();
  if (aiProvider === 'deepseek') {
    return await callDeepSeekApi(promptText, systemInstructionText, {
      modelId,
      temperature,
      timeout,
      throwOnError: true,
    });
  }

  const { apiUrl, headers } = await getApiConfig(modelId, false, 'vertex');

  const attempt = async (tool) => {
    const payload = {
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      tools: [tool],
      generationConfig: { temperature }
    };
    if (systemInstructionText) {
      payload.systemInstruction = { parts: [{ text: systemInstructionText }] };
    }

    const response = await axios.post(apiUrl, payload, {
      headers,
      timeout,
      validateStatus: () => true
    });

    if (response.status !== 200) {
      const detail = JSON.stringify(response.data).substring(0, 300);
      const err = new Error(`Vertex ${response.status}: ${detail}`);
      err.status = response.status;
      err.detail = detail;
      throw err;
    }

    const text = response.data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text)
      .filter(Boolean)
      .join('\n');

    if (!text) {
      const reason = response.data?.candidates?.[0]?.finishReason || 'respons kosong';
      throw new Error(`Model tidak mengembalikan teks (${reason})`);
    }
    return text.trim();
  };

  try {
    return await attempt({ googleSearch: {} });
  } catch (err) {
    const toolFormatRejected = err.status === 400 &&
      /google_search|googleSearch|not supported|unknown name/i.test(err.detail || err.message || '');

    if (!toolFormatRejected) throw err;

    logger.warn('[Gemini] googleSearch ditolak model ini, mundur ke googleSearchRetrieval.');
    return attempt({
      googleSearchRetrieval: {
        dynamicRetrievalConfig: { mode: 'MODE_DYNAMIC', dynamicThreshold: 0.3 }
      }
    });
  }
}


/**
 * Mengubah teks menjadi vektor (embedding) menggunakan Gemini.
 *
 * @param {string} text - Teks yang akan diubah menjadi vektor
 * @returns {Promise<Array<number>|null>} Array of floats (768 dimensi)
 */
export async function generateEmbedding(text) {
  try {
    const { aiProvider } = getSecrets();
    if (aiProvider === 'deepseek') {
      // Vertex AI / Google Embedding dinonaktifkan saat mode DeepSeek aktif
      return null;
    }

    const { apiUrl, headers, isVertex } = await getApiConfig('text-embedding-004', true);

    // Pastikan format Vertex API untuk embedding model terbaru sesuai dengan standar Google Cloud
    const payload = isVertex
      ? { instances: [{ task_type: 'RETRIEVAL_DOCUMENT', title: '', content: text }] }
      : { content: { parts: [{ text }] }, outputDimensionality: 768 };

    const response = await axios.post(apiUrl, payload, {
      headers,
      validateStatus: () => true,
    });

    const json = response.data;
    if (isVertex) {
      if (json.predictions && json.predictions.length > 0) {
        return json.predictions[0].embeddings.values;
      } else {
        logger.error(`⚠️ Respons Vertex AI tidak sesuai (Embed): ${JSON.stringify(json).substring(0, 200)}`);
      }
    } else {
      if (json.embedding && json.embedding.values) {
        return json.embedding.values;
      } else {
        logger.error(`⚠️ Respons Gemini AI tidak sesuai (Embed): ${JSON.stringify(json).substring(0, 200)}`);
      }
    }
    return null;
  } catch (error) {
    logger.error(`❌ Gagal generate embedding: ${error.message}`);
    return null;
  }
}
