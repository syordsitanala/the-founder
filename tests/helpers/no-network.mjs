/**
 * Preload for the hermetic test run: refuses every outbound connection and
 * every DNS lookup that is not for this machine, so no test can reach
 * Telegram, an LLM, Firestore, an MT5 bridge or the VPS by accident.
 *
 *   node --import ./tests/helpers/no-network.mjs tests/test_x.mjs
 *
 * Blocked attempts are written to stderr and, when NO_NETWORK_LOG is set,
 * appended to that file so the runner can report them.
 */
import net from 'node:net';
import dns from 'node:dns';
import fs from 'node:fs';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0', '::', '']);
const logFile = process.env.NO_NETWORK_LOG || '';

function isLocal(host) {
  const h = String(host ?? '').toLowerCase();
  return LOCAL_HOSTS.has(h) || h.endsWith('.localhost') || /^127\./.test(h);
}

function report(line) {
  process.stderr.write(`${line}\n`);
  if (logFile) {
    try { fs.appendFileSync(logFile, `${line}\n`); } catch { /* best effort */ }
  }
}

function refusal(kind, host, port) {
  const line = `[no-network] blocked ${kind} ${host}${port !== undefined ? `:${port}` : ''}`;
  report(line);
  return Object.assign(new Error(`${line} (outbound network is disabled in tests)`), {
    code: kind === 'dns' ? 'ENOTFOUND' : 'ECONNREFUSED',
    hostname: host
  });
}

// ---- TCP / TLS / HTTP(S) / HTTP2 / gRPC all end in net.Socket#connect ----
function targetOf(args) {
  let opts = args[0];
  if (Array.isArray(opts)) opts = opts[0];
  if (opts && typeof opts === 'object') {
    return { host: opts.host ?? opts.hostname ?? 'localhost', port: opts.port, path: opts.path };
  }
  if (typeof opts === 'number' || (typeof opts === 'string' && /^\d+$/.test(opts))) {
    return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: opts };
  }
  if (typeof opts === 'string') return { path: opts };
  return { host: 'localhost' };
}

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connectLocalOnly(...args) {
  const target = targetOf(args);
  if (target.path || isLocal(target.host)) return originalConnect.apply(this, args);
  const err = refusal('tcp', target.host, target.port);
  process.nextTick(() => this.destroy(err));
  return this;
};

// ---- DNS: no lookups for names outside this machine ----
const originalLookup = dns.lookup;
dns.lookup = function lookupLocalOnly(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  if (isLocal(hostname) || net.isIP(String(hostname))) return originalLookup.apply(this, arguments);
  const err = refusal('dns', hostname);
  process.nextTick(() => cb(err));
  return {};
};

const originalPromiseLookup = dns.promises.lookup;
dns.promises.lookup = async function promiseLookupLocalOnly(hostname, ...rest) {
  if (isLocal(hostname) || net.isIP(String(hostname))) return originalPromiseLookup.call(this, hostname, ...rest);
  throw refusal('dns', hostname);
};

const RESOLVERS = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx',
  'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'];

function blockCallbackResolver(target) {
  for (const name of RESOLVERS) {
    if (typeof target[name] !== 'function') continue;
    target[name] = function resolveRefused(hostname, ...rest) {
      const cb = rest.reverse().find((x) => typeof x === 'function');
      const err = refusal('dns', hostname);
      if (cb) process.nextTick(() => cb(err));
    };
  }
}

function blockPromiseResolver(target) {
  for (const name of RESOLVERS) {
    if (typeof target[name] !== 'function') continue;
    target[name] = async function resolveRefused(hostname) {
      throw refusal('dns', hostname);
    };
  }
}

blockCallbackResolver(dns);
blockCallbackResolver(dns.Resolver.prototype);
blockPromiseResolver(dns.promises);
blockPromiseResolver(dns.promises.Resolver.prototype);
