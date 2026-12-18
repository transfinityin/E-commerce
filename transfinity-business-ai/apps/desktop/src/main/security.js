'use strict';
/**
 * Renderer hardening.
 *
 *  - The UI is served from the app's own files through a private scheme (tf-app://ui/…) by an
 *    allowlist of file names; nothing remote is ever loaded into a window.
 *  - A strict Content-Security-Policy is sent as a response header with every UI file.
 *  - The UI session blocks every request that is not tf-app:// (defence in depth behind the CSP).
 *  - Navigation, redirects, new windows and <webview> are blocked for every web contents.
 *  - Permissions: only microphone audio, only for the assistant panel, only while the
 *    "Microphone" switch is on. Everything else (camera, screen, geolocation, notifications from
 *    pages, clipboard read, USB/HID/serial …) is denied.
 */
const fs = require('node:fs');
const path = require('node:path');

const UI_SCHEME = 'tf-app';
const UI_HOST = 'ui';
const UI_ORIGIN = `${UI_SCHEME}://${UI_HOST}`;
const UI_PARTITION = 'tf-ui'; // in-memory session (no "persist:" prefix): nothing from the UI is written to disk

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "media-src 'self' blob:",
  "connect-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
  "trusted-types 'none'",
].join('; ');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

function registerSchemes(protocol) {
  protocol.registerSchemesAsPrivileged([{ scheme: UI_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false, allowServiceWorkers: false } }]);
}

/** Build the allowlist of UI files once (flat directory, known extensions only). */
function listUiFiles(rendererDir) {
  const files = new Map();
  for (const name of fs.readdirSync(rendererDir)) {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) continue;
    const ext = path.extname(name).toLowerCase();
    if (MIME[ext]) files.set(`/${name}`, { file: path.join(rendererDir, name), mime: MIME[ext] });
  }
  return files;
}

function resolveUiRequest(files, requestUrl) {
  let url;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  if (url.protocol !== `${UI_SCHEME}:` || url.host !== UI_HOST) return null;
  return files.get(url.pathname) || null;
}

function isUiUrl(value) {
  return typeof value === 'string' && (value === UI_ORIGIN || value.startsWith(`${UI_ORIGIN}/`));
}

/**
 * @param {Electron.Session} uiSession
 * @param {{rendererDir:string, isMicAllowed:(webContents:Electron.WebContents|null)=>boolean, onBlocked?:(what:string, detail:string)=>void}} opts
 */
function hardenUiSession(uiSession, { rendererDir, isMicAllowed, onBlocked }) {
  const files = listUiFiles(rendererDir);
  const blocked = onBlocked || (() => {});

  uiSession.protocol.handle(UI_SCHEME, (request) => {
    const entry = request.method === 'GET' ? resolveUiRequest(files, request.url) : null;
    if (!entry) {
      blocked('ui-file', request.url);
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    }
    return new Response(fs.readFileSync(entry.file), {
      status: 200,
      headers: {
        'content-type': entry.mime,
        'content-security-policy': CSP,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cache-control': 'no-store',
      },
    });
  });

  // Nothing but the app's own files may be requested by a window.
  uiSession.webRequest.onBeforeRequest((details, callback) => {
    const ok = isUiUrl(details.url) || details.url.startsWith('devtools://');
    if (!ok) blocked('request', details.url);
    callback({ cancel: !ok });
  });

  uiSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const audioOnly = permission === 'media' && Array.isArray(details.mediaTypes) && details.mediaTypes.length > 0 && details.mediaTypes.every((t) => t === 'audio');
    const allow = audioOnly && isUiUrl(details.requestingUrl || '') && isMicAllowed(webContents);
    if (!allow) blocked('permission', permission);
    callback(Boolean(allow));
  });
  uiSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (permission !== 'media') return false;
    if (details && details.mediaType && details.mediaType !== 'audio') return false;
    return isUiUrl(requestingOrigin || '') && isMicAllowed(webContents);
  });
  if (typeof uiSession.setDevicePermissionHandler === 'function') uiSession.setDevicePermissionHandler(() => false);
  if (typeof uiSession.setDisplayMediaRequestHandler === 'function') uiSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  uiSession.on('will-download', (event) => {
    blocked('download', '');
    event.preventDefault();
  });
  return { files };
}

/** Applies to every web contents the app ever creates. */
function hardenWebContents(app, onBlocked) {
  const blocked = onBlocked || (() => {});
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event, url) => {
      blocked('navigation', url);
      event.preventDefault();
    });
    contents.on('will-redirect', (event, url) => {
      blocked('redirect', url);
      event.preventDefault();
    });
    contents.on('will-frame-navigate', (event) => {
      blocked('frame-navigation', event.url || '');
      event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url }) => {
      blocked('window-open', url);
      return { action: 'deny' };
    });
    contents.on('will-attach-webview', (event) => {
      blocked('webview', '');
      event.preventDefault();
    });
  });
}

/** webPreferences shared by every window. */
function secureWebPreferences(preload, uiSession) {
  return {
    preload,
    session: uiSession,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    experimentalFeatures: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    devTools: false,
    backgroundThrottling: true,
  };
}

module.exports = { UI_SCHEME, UI_HOST, UI_ORIGIN, UI_PARTITION, CSP, registerSchemes, hardenUiSession, hardenWebContents, secureWebPreferences, isUiUrl, listUiFiles, resolveUiRequest };
