'use strict';
/**
 * Local persistence of the desktop companion. No Electron import here: the encryption provider
 * (Electron `safeStorage`) is injected, so the rules are unit tested with a fake.
 *
 *  - settings.json   plain JSON, validated on every read (never holds secrets)
 *  - session.bin     the device session token, ENCRYPTED with the operating-system vault
 *                    (Windows DPAPI through safeStorage). When OS encryption is not available the
 *                    token is kept in memory only ("session-only") and never written to disk.
 *  - actions.log     one JSON line per attempted desktop action
 */
const fs = require('node:fs');
const path = require('node:path');
const { sanitizeSettings } = require('../shared/settings');

function writeFileAtomic(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: mode || 0o600 });
  fs.renameSync(tmp, file);
}

function createSettingsStore(dir) {
  const file = path.join(dir, 'settings.json');
  let cache = null;
  return {
    file,
    load() {
      if (cache) return cache;
      let raw = null;
      try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        raw = null;
      }
      cache = sanitizeSettings(raw);
      return cache;
    },
    save(settings) {
      cache = sanitizeSettings(settings);
      try {
        writeFileAtomic(file, JSON.stringify(cache, null, 2));
      } catch (err) {
        return { ok: false, error: err.message };
      }
      return { ok: true };
    },
  };
}

/**
 * @param {{dir:string, safeStorage:{isEncryptionAvailable():boolean, encryptString(s:string):Buffer, decryptString(b:Buffer):string, getSelectedStorageBackend?():string}, platform?:string}} opts
 */
function createTokenStore({ dir, safeStorage, platform = process.platform }) {
  const file = path.join(dir, 'session.bin');
  let memory = null; // { token, origin }

  function encryptionUsable() {
    try {
      if (!safeStorage || !safeStorage.isEncryptionAvailable()) return false;
      // On Linux without a keyring Chromium falls back to a hard-coded key ("basic_text"):
      // that is obfuscation, not encryption, so it does not count.
      if (platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function') {
        const backend = safeStorage.getSelectedStorageBackend();
        if (backend === 'basic_text' || backend === 'unknown') return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function removeFile() {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* nothing to remove */
    }
  }

  return {
    file,
    /** 'encrypted' = stored with the OS vault; 'session-only' = memory only, sign in again after a restart. */
    mode() {
      return encryptionUsable() ? 'encrypted' : 'session-only';
    },
    /**
     * @param {string} origin the API origin the token was issued by — a token is never returned for another server
     * @returns {string|null}
     */
    load(origin) {
      if (memory) return memory.origin === origin ? memory.token : null;
      if (!encryptionUsable()) return null;
      try {
        const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!envelope || envelope.v !== 1 || envelope.origin !== origin || typeof envelope.data !== 'string') return null;
        const token = safeStorage.decryptString(Buffer.from(envelope.data, 'base64'));
        if (!token) return null;
        memory = { token, origin };
        return token;
      } catch {
        return null;
      }
    },
    /** @returns {'encrypted'|'session-only'} how the token is being kept */
    save(token, origin) {
      memory = { token, origin };
      if (!encryptionUsable()) {
        removeFile();
        return 'session-only';
      }
      try {
        const data = safeStorage.encryptString(token).toString('base64');
        writeFileAtomic(file, JSON.stringify({ v: 1, origin, data }));
        return 'encrypted';
      } catch {
        removeFile();
        return 'session-only';
      }
    },
    clear() {
      memory = null;
      removeFile();
    },
  };
}

function createActionLog(dir, { maxBytes = 512 * 1024 } = {}) {
  const file = path.join(dir, 'actions.log');
  return {
    file,
    append(entry) {
      const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
      try {
        fs.mkdirSync(dir, { recursive: true });
        try {
          if (fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`);
        } catch {
          /* no log yet */
        }
        fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
      } catch {
        /* logging must never break the app */
      }
    },
    recent(limit = 50) {
      try {
        const read = (f) => {
          try {
            return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
          } catch {
            return [];
          }
        };
        let lines = read(file);
        if (lines.length < limit) lines = [...read(`${file}.1`), ...lines];
        return lines
          .slice(-limit)
          .reverse()
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
      } catch {
        return [];
      }
    },
  };
}

module.exports = { createSettingsStore, createTokenStore, createActionLog, writeFileAtomic };
