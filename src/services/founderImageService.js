/**
 * ============================================================
 * founderImageService.js — Gambar AI untuk TheFounderAI (Telegram)
 * ============================================================
 * Satu-satunya jalur gambar yang dipakai bot sinyal: perintah
 * [CMD:IMAGE: ...] di jawaban chat bebas. Dipindahkan apa adanya dari
 * mediaService.generateAiImageDirect (repo lama) supaya bot tidak lagi
 * bergantung pada modul media gereja.
 * ============================================================
 */

import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getVertexAccessToken } from './geminiService.js';
import { getSecrets } from '../config/appConfig.js';
import logger from '../utils/logger.js';

/**
 * Menghasilkan gambar secara langsung menggunakan Google Vertex AI Gemini 3.1 Flash Lite Image.
 * Menyimpan file lokal di public/images dan mengembalikan path & base64.
 *
 * @param {string} prompt - Deskripsi gambar
 * @returns {Promise<{filePath: string, fileName: string, imageBase64: string, textResponse: string}>}
 */
export async function generateAiImageDirect(prompt) {
  const enhancedPrompt = (prompt || '').trim();
  if (!enhancedPrompt) throw new Error('Prompt gambar tidak boleh kosong');

  const token = await getVertexAccessToken();
  const { vertexProjectId } = getSecrets();
  const modelId = 'gemini-3.1-flash-lite-image';

  const apiUrl = `https://aiplatform.googleapis.com/v1/projects/${vertexProjectId}/locations/global/publishers/google/models/${modelId}:generateContent`;

  const payload = {
    contents: {
      role: 'user',
      parts: {
        text: enhancedPrompt
      }
    },
    generation_config: {
      response_modalities: ['TEXT', 'IMAGE']
    }
  };

  const aiResponse = await axios.post(apiUrl, payload, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    validateStatus: () => true
  });

  if (aiResponse.status !== 200) {
    const detail = JSON.stringify(aiResponse.data).substring(0, 150);
    throw new Error(`Gagal memanggil AI Image (${aiResponse.status}): ${detail}`);
  }

  const parts = aiResponse.data?.candidates?.[0]?.content?.parts || [];
  let textResponse = '';
  let imageBase64 = '';

  for (const part of parts) {
    if (part.text) {
      textResponse += part.text;
    }
    if (part.inlineData) {
      imageBase64 = part.inlineData.data;
    } else if (part.inline_data) {
      imageBase64 = part.inline_data.data;
    }
  }

  if (!imageBase64) {
    logger.error(`AI tidak mengembalikan gambar. Vertex AI Response: ${JSON.stringify(aiResponse.data).substring(0, 1000)}`);
    throw new Error('AI tidak mengembalikan gambar (safety block atau internal error)');
  }

  const fileName = `image_${Date.now()}.png`;
  const dirPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'images');
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
  const filePath = path.join(dirPath, fileName);
  fs.writeFileSync(filePath, Buffer.from(imageBase64, 'base64'));

  return { filePath, fileName, imageBase64, textResponse };
}

export default { generateAiImageDirect };
