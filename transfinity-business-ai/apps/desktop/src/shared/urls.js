'use strict';
/**
 * URL rules of the desktop companion. Pure functions, no Electron imports (unit tested).
 *
 * - The backend ("API") and the web app are configured as bare ORIGINS (scheme + host + port).
 * - The app only ever opens links in the browser that live on the configured web origin.
 * - A non-localhost server that is not https is allowed but flagged, so the UI can warn.
 */

const LOCAL_HOSTS = new Set(['localhost', '[::1]', '::1']);

function isLocalHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (LOCAL_HOSTS.has(h)) return true;
  if (h.endsWith('.localhost')) return true;
  return /^127(\.\d{1,3}){3}$/.test(h);
}

/**
 * Validate a server URL typed by the user.
 * @returns {{ok:true, origin:string, local:boolean, insecure:boolean} | {ok:false, error:string}}
 */
function parseServerUrl(input) {
  if (typeof input !== 'string') return { ok: false, error: 'Enter a server address' };
  const text = input.trim();
  if (!text) return { ok: false, error: 'Enter a server address' };
  if (text.length > 300) return { ok: false, error: 'The address is too long' };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: 'This is not a valid address. Example: https://ai.example.com' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: 'The address must start with http:// or https://' };
  if (url.username || url.password) return { ok: false, error: 'The address must not contain a user name or password' };
  if (!url.hostname) return { ok: false, error: 'The address has no host name' };
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    return { ok: false, error: 'Enter only the server address (no path), for example https://ai.example.com' };
  }
  const local = isLocalHost(url.hostname);
  return { ok: true, origin: url.origin, local, insecure: url.protocol === 'http:' && !local };
}

/** A path inside the web app: must be a plain absolute path, never a full URL or protocol-relative one. */
function isSafeWebPath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 500) return false;
  if (!path.startsWith('/') || path.startsWith('//')) return false;
  if (path.includes('\\') || path.includes('..')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f]/.test(path)) return false;
  return /^\/[A-Za-z0-9\-._~/?=&%+:@,]*$/.test(path);
}

/**
 * Build a URL on the configured web origin. Returns null when anything is off.
 * @param {string} webOrigin configured web origin (already validated with parseServerUrl)
 * @param {string} path absolute path inside the web app
 */
function buildWebUrl(webOrigin, path) {
  const base = parseServerUrl(webOrigin);
  if (!base.ok || !isSafeWebPath(path)) return null;
  let url;
  try {
    url = new URL(path, base.origin);
  } catch {
    return null;
  }
  if (url.origin !== base.origin) return null;
  return url.toString();
}

/** The single gate in front of shell.openExternal: http(s) only, and only the configured web origin. */
function isAllowedExternalUrl(candidate, webOrigin) {
  const base = parseServerUrl(webOrigin);
  if (!base.ok || typeof candidate !== 'string' || candidate.length > 2000) return false;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return url.origin === base.origin;
}

/**
 * Notification links come from the server as web-app paths such as `/app/approvals?id=…`.
 * Only paths under /app/ are accepted; anything else is ignored.
 */
function safeNotificationPath(link) {
  if (!isSafeWebPath(link)) return null;
  return link === '/app' || link.startsWith('/app/') || link.startsWith('/app?') ? link : null;
}

module.exports = { parseServerUrl, isLocalHost, isSafeWebPath, buildWebUrl, isAllowedExternalUrl, safeNotificationPath };
