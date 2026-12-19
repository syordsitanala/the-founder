/**
 * ============================================================
 * robotController.js — Controller for EA Upload & Catalog
 * ============================================================
 * Menangani API parsing source code MQL5 (.mq5), penyimpanan
 * robot baru, dan daftar robot dinamis.
 * ============================================================
 */

import {
  parseMq5Code,
  saveRobot,
  listRobots,
  getRobotBySlug,
  deleteRobotBySlug
} from '../services/robotService.js';
import logger from '../utils/logger.js';

/**
 * POST /api/tenants/founder/robots/parse
 * Menerima file content .mq5 dan mengembalikan parameter terurai
 */
export async function handleParseMq5(req, res) {
  try {
    const { content, filename } = req.body;
    if (!content) {
      return res.status(400).json({
        success: false,
        error: 'Konten file MQL5 tidak boleh kosong.'
      });
    }

    const parsed = parseMq5Code(content, filename);
    res.status(200).json({
      success: true,
      message: `Berhasil mengurai "${parsed.title}"`,
      data: parsed
    });
  } catch (error) {
    logger.error(`❌ Gagal parse MQL5 EA: ${error.message}`);
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
}

/**
 * POST /api/tenants/founder/robots/upload
 * Menerima data robot terurai, menyimpannya ke katalog, dan grounding ke TheFounderAI
 */
export async function handleUploadRobot(req, res) {
  try {
    const robotData = req.body;
    if (!robotData || !robotData.title) {
      return res.status(400).json({
        success: false,
        error: 'Data robot tidak lengkap.'
      });
    }

    const saved = await saveRobot(robotData);
    res.status(201).json({
      success: true,
      message: `Robot "${saved.title}" berhasil dipublikasikan dan dipelajari oleh TheFounderAI!`,
      data: saved
    });
  } catch (error) {
    logger.error(`❌ Gagal simpan robot EA: ${error.message}`);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
}

/**
 * GET /api/tenants/founder/robots
 * Mengambil daftar custom EA yang tersimpan
 */
export async function handleListRobots(req, res) {
  try {
    const robots = await listRobots();
    res.status(200).json({
      success: true,
      count: robots.length,
      data: robots
    });
  } catch (error) {
    logger.error(`❌ Gagal ambil daftar robot: ${error.message}`);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
}

/**
 * GET /api/tenants/founder/robots/:slug
 * Mengambil detail robot spesifik
 */
export async function handleGetRobot(req, res) {
  try {
    const { slug } = req.params;
    const robot = await getRobotBySlug(slug);
    if (!robot) {
      return res.status(404).json({
        success: false,
        error: `Robot "${slug}" tidak ditemukan.`
      });
    }
    res.status(200).json({
      success: true,
      data: robot
    });
  } catch (error) {
    logger.error(`❌ Gagal ambil robot "${req.params.slug}": ${error.message}`);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
}

/**
 * DELETE /api/tenants/founder/robots/:slug
 * Menghapus robot
 */
export async function handleDeleteRobot(req, res) {
  try {
    const { slug } = req.params;
    const ok = await deleteRobotBySlug(slug);
    res.status(200).json({
      success: ok,
      message: ok ? `Robot "${slug}" berhasil dihapus.` : 'Robot tidak ditemukan.'
    });
  } catch (error) {
    logger.error(`❌ Gagal hapus robot "${req.params.slug}": ${error.message}`);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
}
