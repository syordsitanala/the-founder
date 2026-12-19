import path from 'path';

const normalizeDomain = (domain) => domain.trim().toLowerCase().split(':')[0];

// Domain milik The Founder sendiri (dipisah koma). Situs tetap menjawab di
// root pada host lain juga (URL Cloud Run, localhost); daftar ini menandai
// host mana yang dianggap domain sendiri (tenantContext.mode = custom-domain).
export const DEFAULT_FOUNDER_DOMAINS = 'founder.syordsitanala.com';

const founderDomains = (process.env.FOUNDER_DOMAINS || DEFAULT_FOUNDER_DOMAINS)
  .split(',')
  .map(normalizeDomain)
  .filter(Boolean);

export const tenants = Object.freeze({
  founder: Object.freeze({
    id: 'founder',
    name: 'The Founder',
    sharedBasePath: '/founder',
    apiBasePath: '/api/tenants/founder',
    publicDirectory: path.join('public', 'tenants', 'founder'),
    domains: founderDomains
  })
});

export function getTenantByHostname(hostname = '') {
  const normalizedHostname = normalizeDomain(hostname);
  return Object.values(tenants).find((tenant) => tenant.domains.includes(normalizedHostname)) || null;
}

export function getTenantByPath(pathname = '') {
  return Object.values(tenants).find((tenant) => (
    pathname === tenant.sharedBasePath || pathname.startsWith(`${tenant.sharedBasePath}/`)
  )) || null;
}
