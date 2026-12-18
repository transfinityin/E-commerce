'use strict';
/**
 * Settings schema of the desktop companion: defaults, sanitising what is read from disk and
 * strict validation of every change coming from the UI. Pure (unit tested).
 *
 * Settings never contain the password or the session token.
 */
const { parseServerUrl } = require('./urls');
const { ACTION_IDS, defaultActionSettings } = require('./actions');

const DEFAULT_HOTKEY = 'Ctrl+Shift+Space';

const DEFAULTS = Object.freeze({
  apiUrl: 'http://127.0.0.1:4000',
  webUrl: 'http://localhost:3000',
  hotkey: DEFAULT_HOTKEY,
  /** Mirrors the operating-system login item; OFF until the user switches it on. */
  startWithWindows: false,
  /** Master switch. When false the main process denies every microphone request. */
  micEnabled: true,
  language: 'en',
  speechRate: 1,
  /** Read every answer aloud automatically (answers to spoken questions are always read). */
  speakAnswers: false,
  actions: Object.freeze(defaultActionSettings()),
  orbPosition: null,
});

const MODIFIERS = new Set(['Ctrl', 'Control', 'Alt', 'Shift', 'Super', 'Meta', 'CommandOrControl', 'CmdOrCtrl', 'AltGr']);
const NAMED_KEYS = new Set([
  'Space', 'Tab', 'Enter', 'Return', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'Up', 'Down', 'Left', 'Right', 'Plus', 'Escape', 'Esc',
]);

/**
 * A global hotkey must have at least one of Ctrl/Alt/Super plus exactly one key, so the app can
 * never swallow ordinary typing (a bare letter or Shift+letter is refused).
 */
function isValidAccelerator(value) {
  if (typeof value !== 'string' || value.length > 60) return false;
  const parts = value.split('+').map((p) => p.trim());
  if (parts.length < 2 || parts.some((p) => !p)) return false;
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  if (!mods.every((m) => MODIFIERS.has(m))) return false;
  if (new Set(mods).size !== mods.length) return false;
  if (!mods.some((m) => m !== 'Shift')) return false;
  if (MODIFIERS.has(key)) return false;
  return /^[A-Z0-9]$/.test(key) || /^F([1-9]|1\d|2[0-4])$/.test(key) || NAMED_KEYS.has(key);
}

function validPosition(p) {
  return p && typeof p === 'object' && Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) < 100000 && Math.abs(p.y) < 100000
    ? { x: Math.round(p.x), y: Math.round(p.y) }
    : null;
}

const VALIDATORS = {
  apiUrl(v) {
    const r = parseServerUrl(v);
    return r.ok ? { ok: true, value: r.origin } : { ok: false, error: `Server address: ${r.error}` };
  },
  webUrl(v) {
    const r = parseServerUrl(v);
    return r.ok ? { ok: true, value: r.origin } : { ok: false, error: `Web address: ${r.error}` };
  },
  hotkey(v) {
    return isValidAccelerator(v)
      ? { ok: true, value: v.split('+').map((p) => p.trim()).join('+') }
      : { ok: false, error: 'The hotkey needs Ctrl, Alt or the Windows key plus one key, for example Ctrl+Shift+Space' };
  },
  startWithWindows: (v) => (typeof v === 'boolean' ? { ok: true, value: v } : { ok: false, error: 'startWithWindows must be on or off' }),
  micEnabled: (v) => (typeof v === 'boolean' ? { ok: true, value: v } : { ok: false, error: 'micEnabled must be on or off' }),
  speakAnswers: (v) => (typeof v === 'boolean' ? { ok: true, value: v } : { ok: false, error: 'speakAnswers must be on or off' }),
  language: (v) => (v === 'en' || v === 'ta' ? { ok: true, value: v } : { ok: false, error: 'Language must be English or Tamil' }),
  speechRate: (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0.5 && v <= 2 ? { ok: true, value: Math.round(v * 100) / 100 } : { ok: false, error: 'Speech rate must be between 0.5 and 2' }),
  actions(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'actions must be an object' };
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (!ACTION_IDS.includes(k)) return { ok: false, error: `Unknown action "${k}"` };
      if (typeof val !== 'boolean') return { ok: false, error: `Action "${k}" must be on or off` };
      out[k] = val;
    }
    return { ok: true, value: out };
  },
  orbPosition(v) {
    if (v === null) return { ok: true, value: null };
    const p = validPosition(v);
    return p ? { ok: true, value: p } : { ok: false, error: 'Invalid position' };
  },
};

const SETTING_KEYS = Object.keys(VALIDATORS);

/** Turn whatever was read from disk into a complete, valid settings object (invalid parts fall back to defaults). */
function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of SETTING_KEYS) {
    if (key === 'actions') {
      const merged = defaultActionSettings();
      if (src.actions && typeof src.actions === 'object') {
        for (const id of ACTION_IDS) if (typeof src.actions[id] === 'boolean') merged[id] = src.actions[id];
      }
      out.actions = merged;
      continue;
    }
    const res = key in src ? VALIDATORS[key](src[key]) : { ok: false };
    out[key] = res.ok ? res.value : DEFAULTS[key];
  }
  return out;
}

/**
 * Apply a change from the UI. Unknown keys and invalid values are rejected as a whole.
 * @returns {{ok:true, settings:object, changed:string[]} | {ok:false, errors:string[]}}
 */
function applySettingsPatch(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, errors: ['Nothing to change'] };
  const errors = [];
  const next = { ...current, actions: { ...current.actions } };
  const changed = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!SETTING_KEYS.includes(key)) {
      errors.push(`Unknown setting "${key}"`);
      continue;
    }
    const res = VALIDATORS[key](value);
    if (!res.ok) {
      errors.push(res.error);
      continue;
    }
    if (key === 'actions') next.actions = { ...next.actions, ...res.value };
    else next[key] = res.value;
    if (JSON.stringify(next[key]) !== JSON.stringify(current[key])) changed.push(key);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, settings: next, changed };
}

/** Warnings worth showing permanently (for example a remote server without https). */
function settingsWarnings(settings) {
  const warnings = [];
  const api = parseServerUrl(settings.apiUrl);
  if (api.ok && api.insecure) warnings.push({ code: 'insecure_api', message: `The server ${api.origin} is not using https. Your sign-in and business data would travel unencrypted. Use https for any server that is not this computer.` });
  const web = parseServerUrl(settings.webUrl);
  if (web.ok && web.insecure) warnings.push({ code: 'insecure_web', message: `The web address ${web.origin} is not using https.` });
  return warnings;
}

module.exports = { DEFAULTS, DEFAULT_HOTKEY, SETTING_KEYS, isValidAccelerator, sanitizeSettings, applySettingsPatch, settingsWarnings };
