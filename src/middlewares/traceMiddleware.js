import { AsyncLocalStorage } from 'async_hooks';
import crypto from 'crypto';

export const asyncLocalStorage = new AsyncLocalStorage();

/**
 * Middleware untuk men-generate dan menyimpan Trace ID
 * menggunakan AsyncLocalStorage.
 */
export function traceMiddleware(req, res, next) {
  // Gunakan Trace ID dari Google Cloud Load Balancer jika ada, atau buat UUID baru
  const traceId = req.headers['x-cloud-trace-context'] || crypto.randomUUID();

  const context = {
    traceId
  };

  asyncLocalStorage.run(context, () => {
    next();
  });
}

/**
 * Mengambil konteks aktif dari penyimpanan async.
 * Dipanggil oleh logger.js
 * 
 * @returns {Object} context object (traceId)
 */
export function getTraceContext() {
  return asyncLocalStorage.getStore() || {};
}
