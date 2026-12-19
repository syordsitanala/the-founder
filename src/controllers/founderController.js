/**
 * ============================================================
 * founderController.js — Controller for The Founder & Brain
 * ============================================================
 * Mengendalikan endpoint streaming chat dan pengelolaan dokumen
 * brain di koleksi Firestore terpisah: founder_brain.
 * ============================================================
 */

import {
  saveBrainDocument,
  listBrainDocuments,
  deleteBrainDocument,
  streamFounderChat,
  cleanupAllFounderData
} from '../services/founderService.js';
import logger from '../utils/logger.js';

/**
 * POST /api/chat/founder/stream
 * Streaming respons AI chat (SSE) untuk The Founder
 */
export async function handleChatStream(req, res) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const abortController = new AbortController();

  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
      logger.info('🔌 Client menutup koneksi stream The Founder.');
    }
  });

  try {
    const { prompt = '', history = [], model = 'deepseek-chat', systemPrompt = null } = req.body;

    if (!prompt && (!history || history.length === 0)) {
      res.write(`data: ${JSON.stringify({ error: 'Pertanyaan atau prompt tidak boleh kosong.' })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    await streamFounderChat({
      prompt,
      history,
      model,
      systemPrompt,
      res,
      abortSignal: abortController.signal
    });
  } catch (error) {
    logger.error(`💥 The Founder Stream Error: ${error.message}`);
    if (!res.headersSent) {
      res.status(500).json({ error: error.message });
    } else {
      res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }
}

/**
 * POST /api/chat/founder/brain/upload
 * Menerima file/teks pengetahuan untuk di-upload ke Firestore founder_brain
 */
export async function handleBrainUpload(req, res) {
  try {
    const { title, filename, data, textContent, mimeType, size } = req.body;
    const allowedTypes = new Set(['application/pdf', 'text/plain', 'text/markdown', 'application/json', '']);
    const maxBytes = 15 * 1024 * 1024;

    if (!data && !textContent) {
      return res.status(400).json({
        success: false,
        error: 'Harap lampirkan file atau teks dokumen brain.'
      });
    }

    if (!allowedTypes.has(mimeType || '')) {
      return res.status(415).json({ success: false, error: 'Tipe file tidak didukung.' });
    }

    if (Number(size) > maxBytes || (data && data.length > Math.ceil(maxBytes * 4 / 3) + 1024)) {
      return res.status(413).json({ success: false, error: 'Ukuran dokumen maksimal 15 MB.' });
    }

    const savedDoc = await saveBrainDocument({
      title: title || filename || 'Brain Knowledge',
      filename: filename || 'brain_data.txt',
      data,
      textContent,
      mimeType: mimeType || 'text/plain',
      size: size || 0
    });

    res.status(200).json({
      success: true,
      message: 'Dokumen berhasil dipelajari dan disimpan ke koleksi founder_brain.',
      data: savedDoc
    });
  } catch (error) {
    logger.error(`❌ Gagal upload brain The Founder: ${error.message}`);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
}

/**
 * GET /api/chat/founder/brain
 * Mengambil daftar dokumen yang ada di koleksi Firestore founder_brain
 */
export async function handleListBrain(req, res) {
  try {
    const docs = await listBrainDocuments();
    res.status(200).json({
      success: true,
      count: docs.length,
      data: docs
    });
  } catch (error) {
    logger.error(`❌ Gagal mengambil daftar brain: ${error.message}`);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
}

/**
 * DELETE /api/chat/founder/brain/:id
 * Menghapus dokumen brain dari Firestore
 */
export async function handleDeleteBrain(req, res) {
  try {
    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID dokumen brain diperlukan.' });
    }

    await deleteBrainDocument(id);
    res.status(200).json({
      success: true,
      message: `Dokumen brain ${id} berhasil dihapus.`
    });
  } catch (error) {
    logger.error(`❌ Gagal menghapus brain: ${error.message}`);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
}

/**
 * GET /api/chat/founder/models
 * Daftar model AI yang tersedia untuk pill selector
 */
export async function handleGetModels(req, res) {
  res.status(200).json({
    success: true,
    defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat', label: 'DeepSeek V3 / Chat', tag: 'Active Default' },
      { id: 'deepseek-reasoner', label: 'DeepSeek R1 / Reasoner', tag: 'Deep Reasoning' }
    ]
  });
}

/**
 * POST /api/chat/founder/brain/clear-all
 * Membersihkan seluruh koleksi founder_brain
 */
export async function handleClearAll(req, res) {
  try {
    await cleanupAllFounderData();
    res.status(200).json({
      success: true,
      message: 'Seluruh data koleksi founder_brain berhasil dibersihkan.'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
}
