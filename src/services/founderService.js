/**
 * ============================================================
 * founderService.js — Isolated Service for The Founder & Brain
 * ============================================================
 * Modul ini 100% TERISOLASI dari bot WhatsApp dan chat utama.
 * Seluruh data brain disimpan di koleksi Firestore: founder_brain.
 * Mudah dihapus kapan saja tanpa efek samping ke fitur lain.
 * ============================================================
 */

import admin from 'firebase-admin';
import pdf from 'pdf-parse/lib/pdf-parse.js';
import axios from 'axios';
import { generateEmbedding, getVertexAccessToken } from './geminiService.js';
import { streamDeepSeekApi } from './deepseekService.js';
import { getSecrets } from '../config/appConfig.js';
import logger from '../utils/logger.js';

const BRAIN_COLLECTION = 'founder_brain';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

/**
 * Mendapatkan instance Firestore secara aman
 */
function getDb() {
  return admin.firestore();
}

/**
 * Memotong teks menjadi array chunks
 */
function chunkText(text, maxCharLength = 1000) {
  if (!text) return [];
  const cleanText = text.replace(/\r\n/g, '\n').replace(/\n\s*\n/g, '\n\n').trim();
  const paragraphs = cleanText.split('\n\n');
  const chunks = [];
  let currentChunk = '';

  for (const para of paragraphs) {
    if (currentChunk.length + para.length > maxCharLength) {
      if (currentChunk.trim().length > 0) {
        chunks.push(currentChunk.trim());
      }
      currentChunk = para + '\n\n';
    } else {
      currentChunk += para + '\n\n';
    }
  }

  if (currentChunk.trim().length > 0) {
    chunks.push(currentChunk.trim());
  }

  return chunks;
}

/**
 * Ekstraksi teks dari file (PDF, TXT, MD, JSON)
 * @param {Buffer|string} fileData - Buffer file atau string Base64/teks
 * @param {string} mimeType - Tipe file
 */
export async function extractTextFromFile(fileData, mimeType = 'text/plain') {
  let buffer;
  if (Buffer.isBuffer(fileData)) {
    buffer = fileData;
  } else if (typeof fileData === 'string') {
    if (fileData.startsWith('data:')) {
      const base64Data = fileData.split(',')[1] || '';
      buffer = Buffer.from(base64Data, 'base64');
    } else if (mimeType.includes('pdf')) {
      buffer = Buffer.from(fileData, 'base64');
    } else {
      return fileData; // plain text
    }
  } else {
    throw new Error('Format data file tidak didukung.');
  }

  if (mimeType.includes('pdf') || buffer.slice(0, 4).toString() === '%PDF') {
    const pdfData = await pdf(buffer);
    return pdfData.text || '';
  }

  return buffer.toString('utf-8');
}

/**
 * Menyimpan dokumen brain ke Firestore koleksi `founder_brain`
 * @param {Object} param0
 * @param {string} param0.title
 * @param {string} param0.filename
 * @param {string|Buffer} param0.data - Base64 atau raw buffer
 * @param {string} param0.mimeType
 * @param {number} param0.size
 */
export async function saveBrainDocument({ title, filename, data, textContent = null, mimeType = 'text/plain', size = 0 }) {
  try {
    const db = getDb();
    let text = textContent;

    if (!text && data) {
      text = await extractTextFromFile(data, mimeType);
    }

    if (!text || text.trim().length === 0) {
      throw new Error('Tidak ada teks yang dapat diekstrak dari file.');
    }

    const docTitle = title || filename || `Brain-${Date.now()}`;
    const chunks = chunkText(text, 1000);
    const docRef = db.collection(BRAIN_COLLECTION).doc();

    logger.info(`🧠 Menyimpan dokumen brain baru: "${docTitle}" (${chunks.length} chunks) ke ${BRAIN_COLLECTION}`);

    // Generate vector embedding untuk setiap chunk jika memungkinkan
    const processedChunks = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunk.length < 15) continue;

      let embedding = null;
      try {
        embedding = await generateEmbedding(chunk);
      } catch (err) {
        logger.warn(`⚠️ Gagal generate vector embedding chunk ${i + 1}: ${err.message}`);
      }

      processedChunks.push({
        index: i,
        content: chunk,
        hasVector: Boolean(embedding),
        // Simpan vector jika didukung
        vector: embedding ? admin.firestore.FieldValue.vector(embedding) : null
      });
    }

    // Simpan dokumen root metadata
    await docRef.set({
      id: docRef.id,
      title: docTitle,
      filename: filename || 'custom_knowledge.txt',
      mimeType: mimeType || 'text/plain',
      size: size || text.length,
      fullTextSnippet: text.substring(0, 300) + (text.length > 300 ? '...' : ''),
      chunkCount: processedChunks.length,
      isActive: true,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // Simpan chunks ke subkoleksi `chunks` di bawah dokumen tersebut
    const batch = db.batch();
    for (const chunk of processedChunks) {
      const chunkDocRef = docRef.collection('chunks').doc(String(chunk.index));
      const chunkData = {
        chunkIndex: chunk.index,
        content: chunk.content,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      };
      if (chunk.vector) {
        chunkData.embedding = chunk.vector;
      }
      batch.set(chunkDocRef, chunkData);
    }
    await batch.commit();

    logger.info(`✅ Dokumen brain berhasil disimpan dengan ID: ${docRef.id}`);
    return {
      id: docRef.id,
      title: docTitle,
      chunkCount: processedChunks.length,
      size: size || text.length
    };
  } catch (error) {
    logger.error(`❌ Gagal menyimpan brain ke Firestore: ${error.message}`);
    throw error;
  }
}

/**
 * Mengambil daftar seluruh dokumen brain di `founder_brain`
 */
export async function listBrainDocuments() {
  try {
    const db = getDb();
    const snapshot = await db.collection(BRAIN_COLLECTION)
      .orderBy('createdAt', 'desc')
      .get();

    return snapshot.docs.map(doc => {
      const d = doc.data();
      return {
        id: doc.id,
        title: d.title || 'Untitled',
        filename: d.filename || '',
        mimeType: d.mimeType || 'text/plain',
        size: d.size || 0,
        chunkCount: d.chunkCount || 0,
        isActive: d.isActive !== false,
        snippet: d.fullTextSnippet || '',
        createdAt: d.createdAt ? d.createdAt.toDate().toISOString() : new Date().toISOString()
      };
    });
  } catch (error) {
    logger.error(`❌ Gagal mengambil daftar brain: ${error.message}`);
    return [];
  }
}

/**
 * Menghapus satu dokumen brain beserta sub-koleksi chunks dari `founder_brain`
 * @param {string} id
 */
export async function deleteBrainDocument(id) {
  try {
    const db = getDb();
    const docRef = db.collection(BRAIN_COLLECTION).doc(id);
    const chunksSnapshot = await docRef.collection('chunks').get();

    const batch = db.batch();
    chunksSnapshot.forEach(c => batch.delete(c.ref));
    batch.delete(docRef);
    await batch.commit();

    logger.info(`🗑️ Dokumen brain ${id} berhasil dihapus dari ${BRAIN_COLLECTION}`);
    return true;
  } catch (error) {
    logger.error(`❌ Gagal menghapus dokumen brain ${id}: ${error.message}`);
    throw error;
  }
}

/**
 * Mengambil konteks pengetahuan dari brain yang relevan dengan pertanyaan
 * @param {string} userQuery
 * @param {number} maxChunks
 */
export async function getRelevantBrainContext(userQuery = '', maxChunks = 4) {
  try {
    const db = getDb();
    const brainDocs = await db.collection(BRAIN_COLLECTION).where('isActive', '==', true).get();
    if (brainDocs.empty) return '';

    // Coba vector search jika query memiliki teks
    let queryVector = null;
    if (userQuery && userQuery.trim().length > 3) {
      try {
        queryVector = await generateEmbedding(userQuery);
      } catch (err) {
        logger.warn(`⚠️ Query vector embedding skip: ${err.message}`);
      }
    }

    const matchedTexts = [];

    for (const brainDoc of brainDocs.docs) {
      const docTitle = brainDoc.data().title || 'Brain Context';
      const chunksRef = brainDoc.ref.collection('chunks');

      if (queryVector) {
        try {
          // Vector findNearest query
          const vectorQuery = chunksRef.findNearest(
            'embedding',
            admin.firestore.FieldValue.vector(queryVector),
            { limit: 2, distanceMeasure: 'COSINE' }
          );
          const vSnapshot = await vectorQuery.get();
          vSnapshot.forEach(doc => {
            matchedTexts.push(`[Sumber: ${docTitle}]\n${doc.data().content}`);
          });
        } catch (e) {
          // Fallback membaca chunks biasa jika vector query belum aktif di collection
          const cSnapshot = await chunksRef.limit(2).get();
          cSnapshot.forEach(doc => {
            matchedTexts.push(`[Sumber: ${docTitle}]\n${doc.data().content}`);
          });
        }
      } else {
        const cSnapshot = await chunksRef.limit(2).get();
        cSnapshot.forEach(doc => {
          matchedTexts.push(`[Sumber: ${docTitle}]\n${doc.data().content}`);
        });
      }

      if (matchedTexts.length >= maxChunks) break;
    }

    if (matchedTexts.length === 0) return '';
    return matchedTexts.slice(0, maxChunks).join('\n\n---\n\n');
  } catch (error) {
    logger.warn(`⚠️ Gagal mengambil konteks brain: ${error.message}`);
    return '';
  }
}

/**
 * Mengalirkan chat streaming SSE untuk The Founder
 */
export async function streamFounderChat({ prompt, history = [], model = 'deepseek-chat', systemPrompt = null, res, abortSignal }) {
  const { geminiApiKey, aiProvider, vertexLocation, vertexProjectId } = getSecrets();
  
  // Ambil konteks brain yang tersimpan
  const brainContext = await getRelevantBrainContext(prompt);

  // Persona TheFounderAI — Expert Advisor Terbaik di Dunia untuk The Founder
  const defaultSystemInstruction = `Kamu adalah TheFounderAI, seorang Expert Advisor terbaik di dunia khusus untuk The Founder.
Karakter & Persona Utama:
- Kamu memiliki keahlian mendalam dalam konsultasi strategis, rekayasa perangkat lunak & arsitektur teknologi mutakhir, analisis problem-solving tingkat tinggi, serta intuisi bisnis dan visi masa depan.
- Gaya komunikasi: Sangat cerdas, analitis, presisi, lugas, santai namun berkelas, solutif, dan penuh pertimbangan tajam layaknya seorang penasihat ahli kelas dunia.
- Selalu panggil The Founder dengan hangat dan bersahabat. Berikan jawaban yang terstruktur rapi, mendalam namun mudah dipahami, dan langsung menyentuh inti persoalan.
- Kamu memahami seluruh arsitektur robot trading The Founder:
  1. Gold Momentum (XAUUSD / M15): Momentum session-liquid framework.
  2. Martingale Trailing (XAUUSD / Adaptive): Algoritma counter-candle (entry berlawanan arah candle sebelumnya: Bullish -> Sell, Bearish -> Buy). SL $3.00, TP $10.00 (USD move). Jika kena SL, EA mengunci arah posisi (lock-direction) dan melipatgandakan lot 2x dengan circuit-breaker maksimal 5 step. Setelah TP atau cap 5 step, lot reset ke awal. Dilengkapi trailing stop dinamis (start $6.00, trailing stop $5.00).
${brainContext ? `\n[PENGETAHUAN KHUSUS DARI BRAIN FIRESTORE (founder_brain)]:\n${brainContext}\nPrioritaskan informasi di atas jika relevan dengan pertanyaan The Founder.` : ''}
`;

  const finalSystemInstruction = systemPrompt
    ? `${systemPrompt}\n\n${defaultSystemInstruction}`
    : defaultSystemInstruction;

  // Format chat contents
  const contents = Array.isArray(history) && history.length > 0 ? [...history] : [];
  if (prompt) {
    contents.push({
      role: 'user',
      parts: [{ text: prompt }]
    });
  }

  let actualModel = String(model || 'deepseek-chat').replace('vertex:', '');
  const isDeepSeek = aiProvider === 'deepseek' || actualModel.toLowerCase().startsWith('deepseek');

  if (isDeepSeek) {
    logger.info(`🚀 The Founder Stream (DeepSeek) [Model: ${actualModel} | Brain Context: ${Boolean(brainContext)}]`);
    const response = await streamDeepSeekApi(contents, finalSystemInstruction, {
      modelId: actualModel,
      temperature: 0.7,
      maxTokens: 8192,
      signal: abortSignal
    });

    if (response.status !== 200) {
      let errData = '';
      response.data.on('data', chunk => { errData += chunk.toString(); });
      await new Promise(r => response.data.on('end', r));
      logger.error(`❌ The Founder DeepSeek Error [${response.status}]: ${errData}`);
      res.write(`data: ${JSON.stringify({ error: `Gagal streaming DeepSeek (${response.status}): ${errData.substring(0, 150)}` })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    let buffer = '';
    response.data.on('data', chunk => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const jsonStr = line.replace(/^data:\s*/, '').trim();
        if (!jsonStr || jsonStr === '[DONE]') continue;
        try {
          const parsed = JSON.parse(jsonStr);
          const deltaText = parsed.choices?.[0]?.delta?.content;
          if (deltaText) {
            res.write(`data: ${JSON.stringify({ text: deltaText })}\n\n`);
          }
        } catch (_) {}
      }
    });

    response.data.on('end', () => {
      res.write('data: [DONE]\n\n');
      res.end();
    });

    response.data.on('error', err => {
      logger.error(`❌ DeepSeek Founder Stream error: ${err.message}`);
      res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }

  // Format payload untuk Gemini / Vertex
  const isVertex = model.startsWith('vertex:') || ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-2.5-flash', 'gemini-2.5-pro'].includes(actualModel);

  let targetUrl = '';
  const headers = { 'Content-Type': 'application/json' };

  if (isVertex || !geminiApiKey) {
    const accessToken = await getVertexAccessToken();
    const loc = vertexLocation || 'global';
    const proj = vertexProjectId || process.env.GOOGLE_CLOUD_PROJECT || 'terunaconnectbot-503815';
    const host = loc === 'global' ? 'aiplatform.googleapis.com' : `${loc}-aiplatform.googleapis.com`;
    
    let vertexModel = 'gemini-3.8-flash';
    if (actualModel.includes('3.8-flash')) vertexModel = 'gemini-3.8-flash';
    else if (actualModel.includes('3.7-flash')) vertexModel = 'gemini-3.7-flash';
    else if (actualModel.includes('3.1-pro')) vertexModel = 'gemini-3.1-pro-preview';
    else if (actualModel.includes('2.5-pro')) vertexModel = 'gemini-2.5-pro';
    else if (actualModel.includes('2.5-flash')) vertexModel = 'gemini-2.5-flash';
    else if (actualModel.startsWith('gemini-')) vertexModel = actualModel;

    targetUrl = `https://${host}/v1/projects/${proj}/locations/${loc}/publishers/google/models/${vertexModel}:streamGenerateContent?alt=sse`;
    headers['Authorization'] = `Bearer ${accessToken}`;
  } else {
    targetUrl = `${GEMINI_BASE_URL}/${actualModel}:streamGenerateContent?alt=sse&key=${geminiApiKey}`;
  }

  const payload = {
    contents,
    systemInstruction: {
      parts: [{ text: finalSystemInstruction }]
    },
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 8192
    }
  };

  logger.info(`🚀 The Founder Stream [Model: ${actualModel} | Brain Context: ${Boolean(brainContext)}]`);

  const response = await axios.post(targetUrl, payload, {
    headers,
    responseType: 'stream',
    signal: abortSignal,
    validateStatus: () => true
  });

  if (response.status !== 200) {
    let errData = '';
    response.data.on('data', chunk => { errData += chunk.toString(); });
    await new Promise(r => response.data.on('end', r));
    logger.error(`❌ The Founder API Error [${response.status}]: ${errData}`);
    res.write(`data: ${JSON.stringify({ error: `Gagal streaming (${response.status}): ${errData.substring(0, 150)}` })}\n\n`);
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  // Alirkan chunk SSE ke frontend
  response.data.on('data', chunk => {
    res.write(chunk);
  });

  response.data.on('end', () => {
    res.end();
  });

  response.data.on('error', err => {
    logger.error(`❌ Stream error: ${err.message}`);
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
}

/**
 * Utility untuk menghapus seluruh data The Founder jika ingin bersih total
 */
export async function cleanupAllFounderData() {
  const db = getDb();
  const snapshot = await db.collection(BRAIN_COLLECTION).get();
  for (const doc of snapshot.docs) {
    await deleteBrainDocument(doc.id);
  }
  logger.info(`🧹 Seluruh data koleksi ${BRAIN_COLLECTION} berhasil dibersihkan.`);
  return true;
}
