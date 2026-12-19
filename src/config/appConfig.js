/**
 * ============================================================
 * appConfig.js — Centralized Configuration
 * ============================================================
 * Semua pengaturan aplikasi dan akses credential terpusat di sini.
 * Credential sensitif dibaca dari environment variables (dotenv).
 *
 * The Founder berdiri sendiri: tidak ada konfigurasi gereja (Sheet,
 * grup/nomor WhatsApp), Taiga, maupun bot utama di sini, dan
 * getSecrets() tidak mewajibkan variabel apa pun.
 * ============================================================
 */

/**
 * Konfigurasi aplikasi yang tidak bersifat rahasia.
 * Semua file lain harus mengambil setting dari objek ini.
 *
 * @constant {Object}
 */
export const AppConfig = {
  /** Timezone untuk formatting tanggal */
  TIMEZONE: 'Asia/Jakarta',

  /** Kanal Notifikasi Default Global. Satu-satunya kanal yang tersisa: 'telegram'. */
  NOTIFICATION_DEFAULT_CHANNEL: (process.env.NOTIFICATION_DEFAULT_CHANNEL || 'telegram').toLowerCase(),

  /** Konfigurasi bot sinyal Telegram (TheFounderAI) */
  TELEGRAM: {
    SIGNAL_BOT_TOKEN: process.env.TELEGRAM_SIGNAL_BOT_TOKEN || '',
    CHAT_ID: process.env.TELEGRAM_CHAT_ID || '',
  },

  /** Toggle Hybrid: Aktifkan Anthropic Claude Opus 5 / Fable 5.1 jika true */
  USING_CLAUDE: (process.env.USING_CLAUDE || 'false').toLowerCase() === 'true' || process.env.USING_CLAUDE === '1',
  CLAUDE_MODEL_ID: process.env.CLAUDE_MODEL_ID || 'claude-opus-5',
  CLAUDE_OPUS_MODEL_ID: process.env.CLAUDE_OPUS_MODEL_ID || 'claude-opus-5',

  /** Konfigurasi DeepSeek AI (Primary Provider, menggantikan Vertex Garden) */
  DEEPSEEK: {
    NAME: (process.env.DEEPSEEK_NAME || process.env.DEEPSEEK_KEY_NAME || '').trim(),
    API_KEY: (process.env.DEEPSEEK_API_KEY || process.env.DEEPSEEK_AUTH_KEY || '').trim(),
    MODEL: (process.env.DEEPSEEK_MODEL || 'deepseek-chat').trim(),
    BASE_URL: (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').trim(),
  },
};

/** URL publik default production */
export const DEFAULT_PUBLIC_URL = 'https://founder.syordsitanala.com';

/**
 * Mendapatkan URL publik aplikasi terverifikasi (selalu HTTPS untuk kompatibilitas Telegram Web Apps).
 * @returns {string}
 */
export function getPublicWebUrl() {
  const raw = process.env.PUBLIC_URL || DEFAULT_PUBLIC_URL;
  return raw.replace(/\/+$/, '');
}

/**
 * Mendapatkan URL basis untuk tenant The Founder (jalur lama /founder, tetap dilayani).
 * @returns {string} Contoh: https://founder.syordsitanala.com/founder
 */
export function getFounderBaseUrl() {
  return `${getPublicWebUrl()}/founder`;
}


/**
 * Mengambil credential sensitif dari environment variables.
 * Tidak pernah melempar error: nilai yang kosong dikembalikan kosong dan
 * pemakainya yang memutuskan (mis. bot tidak mengirim bila token kosong).
 *
 * @returns {{ defaultNotificationChannel: string, telegramSignalBotToken: string, telegramChatId: string, geminiApiKey: string, aiProvider: string, vertexLocation: string, vertexProjectId: string, deepseekName: string, deepseekApiKey: string, deepseekModel: string, deepseekBaseUrl: string, usingClaude: boolean, claudeModelId: string, claudeOpusModelId: string }}
 */
export function getSecrets() {
  const defaultNotificationChannel = (process.env.NOTIFICATION_DEFAULT_CHANNEL || 'telegram').toLowerCase();
  const telegramSignalBotToken = process.env.TELEGRAM_SIGNAL_BOT_TOKEN || '';
  const telegramChatId = process.env.TELEGRAM_CHAT_ID || '';

  const geminiApiKey = process.env.GEMINI_API_KEY;
  const aiProvider = (process.env.AI_PROVIDER || 'deepseek').toLowerCase();
  const vertexLocation = process.env.VERTEX_LOCATION || 'global';
  const vertexProjectId = process.env.VERTEX_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT;

  const deepseekName = (process.env.DEEPSEEK_NAME || process.env.DEEPSEEK_KEY_NAME || '').trim();
  const deepseekApiKey = (process.env.DEEPSEEK_API_KEY || process.env.DEEPSEEK_AUTH_KEY || '').trim();
  const deepseekModel = (process.env.DEEPSEEK_MODEL || 'deepseek-chat').trim();
  const deepseekBaseUrl = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').trim();

  const usingClaude = (process.env.USING_CLAUDE || 'false').toLowerCase() === 'true' || process.env.USING_CLAUDE === '1';
  const claudeModelId = process.env.CLAUDE_MODEL_ID || 'claude-opus-5';
  const claudeOpusModelId = process.env.CLAUDE_OPUS_MODEL_ID || 'claude-opus-5';

  return {
    defaultNotificationChannel,
    telegramSignalBotToken,
    telegramChatId,
    geminiApiKey,
    aiProvider,
    vertexLocation,
    vertexProjectId,
    deepseekName,
    deepseekApiKey,
    deepseekModel,
    deepseekBaseUrl,
    usingClaude,
    claudeModelId,
    claudeOpusModelId
  };
}
