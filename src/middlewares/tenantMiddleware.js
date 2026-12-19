import { getTenantByHostname, getTenantByPath } from '../config/tenants.js';

export function resolveTenant(req, res, next) {
  const hostnameTenant = getTenantByHostname(req.hostname);
  const pathTenant = getTenantByPath(req.path);

  req.tenant = hostnameTenant || pathTenant || null;
  req.tenantContext = req.tenant ? {
    mode: hostnameTenant ? 'custom-domain' : 'shared-path',
    basePath: hostnameTenant ? '' : req.tenant.sharedBasePath
  } : null;

  if (req.tenant) {
    res.locals.tenant = req.tenant;
    res.locals.tenantContext = req.tenantContext;
  }

  next();
}
