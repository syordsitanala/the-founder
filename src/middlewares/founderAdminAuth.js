import logger from '../utils/logger.js';

export function verifyFounderAdmin(req, res, next) {
  const expectedToken = process.env.FOUNDER_ADMIN_TOKEN;
  if (!expectedToken) {
    logger.warn('The Founder Brain access blocked because FOUNDER_ADMIN_TOKEN is not configured.');
    return res.status(503).json({
      success: false,
      error: 'The Founder knowledge administration is not configured.'
    });
  }

  const suppliedToken = req.get('x-founder-admin-token') || req.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (suppliedToken !== expectedToken) {
    return res.status(401).json({ success: false, error: 'Admin access required.' });
  }

  next();
}
