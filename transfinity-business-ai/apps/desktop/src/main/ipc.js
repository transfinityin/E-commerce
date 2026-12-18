'use strict';
/**
 * The complete IPC surface between the windows and the main process.
 *
 * Every channel is listed here with a validator; anything else does not exist. A request is
 * served only when it comes from the main frame of one of the app's own windows showing the
 * app's own UI (tf-app://ui/…). Payloads are validated and normalised before they reach the
 * controller. Renderers never receive the session token and never talk to the network.
 */
const { isUiUrl } = require('./security');

class BadRequest extends Error {}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer);
function obj(v, allowed) {
  if (v === undefined || v === null) v = {};
  if (!isObj(v)) throw new BadRequest('payload must be an object');
  for (const k of Object.keys(v)) if (!allowed.includes(k)) throw new BadRequest(`unexpected field ${k}`);
  return v;
}
function str(v, max, { min = 0, optional = false } = {}) {
  if ((v === undefined || v === null) && optional) return undefined;
  if (typeof v !== 'string' || v.length < min || v.length > max) throw new BadRequest('invalid text');
  return v;
}
function oneOf(v, values, { optional = false } = {}) {
  if ((v === undefined || v === null) && optional) return undefined;
  if (!values.includes(v)) throw new BadRequest('invalid value');
  return v;
}
function bool(v, { optional = false } = {}) {
  if ((v === undefined || v === null) && optional) return undefined;
  if (typeof v !== 'boolean') throw new BadRequest('invalid flag');
  return v;
}
const none = (v) => {
  if (v !== undefined && v !== null) obj(v, []);
  return undefined;
};
const LANGS = ['en', 'ta'];

/** channel → { from: which window may call it, validate } */
const CHANNELS = {
  'state:get': { from: ['panel', 'orb'], validate: none },

  'auth:sign-in': { from: ['panel'], validate: (p) => (obj(p, ['email', 'password']), { email: str(p.email, 200, { min: 1 }), password: str(p.password, 200, { min: 1 }) }) },
  'auth:mfa': { from: ['panel'], validate: (p) => (obj(p, ['code']), { code: str(p.code, 12, { min: 6 }) }) },
  'auth:sign-out': { from: ['panel'], validate: none },

  'assistant:submit': {
    from: ['panel'],
    validate: (p) => (
      obj(p, ['text', 'lang', 'viaVoice', 'conversationId']),
      { text: str(p.text, 4000, { min: 1 }), lang: oneOf(p.lang, LANGS, { optional: true }), viaVoice: bool(p.viaVoice, { optional: true }) || false, conversationId: str(p.conversationId, 36, { min: 36, optional: true }) }
    ),
  },
  'assistant:activity': { from: ['panel'], validate: (p) => (obj(p, ['activity']), { activity: oneOf(p.activity, ['idle', 'listening', 'speaking']) }) },
  'assistant:suggestions': { from: ['panel'], validate: (p) => (obj(p, ['lang']), { lang: oneOf(p.lang, LANGS) }) },

  'chat:conversations': { from: ['panel'], validate: none },
  'chat:messages': { from: ['panel'], validate: (p) => (obj(p, ['id']), { id: str(p.id, 36, { min: 36 }) }) },

  'briefing:get': { from: ['panel'], validate: none },
  'briefing:refresh': { from: ['panel'], validate: none },

  'approvals:list': { from: ['panel'], validate: none },
  'approvals:get': { from: ['panel'], validate: (p) => (obj(p, ['id']), { id: str(p.id, 36, { min: 36 }) }) },
  // Asks the main process to SHOW THE CONFIRMATION for this approval; the decision is sent only if the user confirms there.
  'approvals:decide': {
    from: ['panel'],
    validate: (p) => (obj(p, ['id', 'decision', 'note']), { id: str(p.id, 36, { min: 36 }), decision: oneOf(p.decision, ['approve', 'reject']), note: str(p.note, 2000, { optional: true }) || '' }),
  },

  'notifications:list': { from: ['panel'], validate: none },
  'notifications:read': { from: ['panel'], validate: (p) => (obj(p, ['id']), { id: str(p.id, 36, { min: 36 }) }) },
  'notifications:read-all': { from: ['panel'], validate: none },

  'voice:transcribe': {
    from: ['panel'],
    validate: (p) => {
      obj(p, ['audio', 'mimeType', 'lang']);
      const a = p.audio;
      const bytes = a instanceof ArrayBuffer ? Buffer.from(a) : ArrayBuffer.isView(a) ? Buffer.from(a.buffer, a.byteOffset, a.byteLength) : null;
      if (!bytes || bytes.length === 0 || bytes.length > 12 * 1024 * 1024) throw new BadRequest('invalid audio');
      return { audio: bytes, mimeType: str(p.mimeType, 100, { min: 1 }), lang: oneOf(p.lang, LANGS) };
    },
  },

  'actions:run': {
    from: ['panel'],
    validate: (p) => {
      obj(p, ['id', 'params']);
      const params = p.params === undefined || p.params === null ? {} : p.params;
      if (!isObj(params) || Object.keys(params).length > 4) throw new BadRequest('invalid params');
      for (const v of Object.values(params)) if (typeof v !== 'string' || v.length > 500) throw new BadRequest('invalid params');
      return { id: str(p.id, 60, { min: 1 }), params: { ...params } };
    },
  },
  'actions:log': { from: ['panel'], validate: none },

  'settings:update': {
    from: ['panel'],
    validate: (p) => {
      obj(p, ['patch']);
      if (!isObj(p.patch) || Object.keys(p.patch).length > 20) throw new BadRequest('invalid patch');
      // orbPosition is managed by the main process (dragging), not by the page.
      if ('orbPosition' in p.patch) throw new BadRequest('orbPosition cannot be set from the UI');
      return { patch: JSON.parse(JSON.stringify(p.patch)) };
    },
  },

  'window:hide': { from: ['panel'], validate: none },
  'app:quit': { from: ['panel'], validate: none },

  'orb:drag': { from: ['orb'], validate: (p) => (obj(p, ['phase']), { phase: oneOf(p.phase, ['start', 'move', 'end']) }) },
  'orb:menu': { from: ['orb'], validate: none },
};

const CHANNEL_NAMES = Object.keys(CHANNELS);
const PUSH_CHANNELS = ['state', 'event'];

/**
 * @param {Electron.IpcMain} ipcMain
 * @param {{panel:Electron.BrowserWindow, orb:Electron.BrowserWindow}} windows
 * @param {Record<string, (input:any)=>any>} handlers one function per channel
 * @param {(message:string)=>void} [logError]
 */
function registerIpc(ipcMain, windows, handlers, logError = () => {}) {
  const missing = CHANNEL_NAMES.filter((c) => typeof handlers[c] !== 'function');
  if (missing.length) throw new Error(`IPC handlers missing for: ${missing.join(', ')}`);

  function senderKind(event) {
    const frame = event.senderFrame;
    if (!frame || !isUiUrl(frame.url) || frame.parent) return null;
    for (const kind of ['panel', 'orb']) {
      const win = windows[kind];
      if (win && !win.isDestroyed() && event.sender === win.webContents) return kind;
    }
    return null;
  }

  for (const channel of CHANNEL_NAMES) {
    const def = CHANNELS[channel];
    ipcMain.handle(channel, async (event, payload) => {
      const kind = senderKind(event);
      if (!kind || !def.from.includes(kind)) return { ok: false, code: 'forbidden', message: 'Not allowed.' };
      let input;
      try {
        input = def.validate(payload);
      } catch {
        return { ok: false, code: 'bad_request', message: 'The request was not valid.' };
      }
      try {
        return await handlers[channel](input);
      } catch (err) {
        logError(`${channel}: ${err && err.message}`);
        return { ok: false, code: 'internal', message: 'Something went wrong inside the desktop app.' };
      }
    });
  }
}

module.exports = { CHANNELS, CHANNEL_NAMES, PUSH_CHANNELS, registerIpc, BadRequest };
