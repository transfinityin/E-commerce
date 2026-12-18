'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSettingsStore, createTokenStore, createActionLog } = require('../../src/main/stores');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tf-desktop-test-'));

/** Reversible fake of Electron safeStorage (XOR) — enough to prove the plain token never reaches the disk. */
function fakeSafeStorage({ available = true, backend = 'dpapi' } = {}) {
  const xor = (buf) => Buffer.from(buf.map((b) => b ^ 0x5a));
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (s) => xor(Buffer.from(s, 'utf8')),
    decryptString: (b) => xor(b).toString('utf8'),
  };
}

test('settings are persisted, validated on load and never hold unknown keys', () => {
  const dir = tmp();
  const store = createSettingsStore(dir);
  const s = store.load();
  assert.equal(s.startWithWindows, false);
  assert.equal(store.save({ ...s, language: 'ta', password: 'never' }).ok, true);
  const onDisk = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  assert.equal(onDisk.language, 'ta');
  assert.equal('password' in onDisk, false);
  assert.equal(createSettingsStore(dir).load().language, 'ta');
  fs.writeFileSync(store.file, '{ broken json');
  assert.equal(createSettingsStore(dir).load().language, 'en');
});

test('token is stored encrypted and only returned for the server that issued it', () => {
  const dir = tmp();
  const token = 'tfs_super-secret-device-token';
  const store = createTokenStore({ dir, safeStorage: fakeSafeStorage(), platform: 'win32' });
  assert.equal(store.mode(), 'encrypted');
  assert.equal(store.save(token, 'https://ai.example.com'), 'encrypted');
  const raw = fs.readFileSync(store.file, 'utf8');
  assert.equal(raw.includes(token), false, 'plain token must not be on disk');
  assert.equal(raw.includes(Buffer.from(token).toString('base64')), false);

  const again = createTokenStore({ dir, safeStorage: fakeSafeStorage(), platform: 'win32' });
  assert.equal(again.load('https://ai.example.com'), token);
  const other = createTokenStore({ dir, safeStorage: fakeSafeStorage(), platform: 'win32' });
  assert.equal(other.load('https://evil.example.com'), null, 'never hand the token to another server');

  again.clear();
  assert.equal(fs.existsSync(store.file), false);
  assert.equal(createTokenStore({ dir, safeStorage: fakeSafeStorage(), platform: 'win32' }).load('https://ai.example.com'), null);
});

test('without OS encryption the token is session-only: nothing is written to disk', () => {
  const dir = tmp();
  const store = createTokenStore({ dir, safeStorage: fakeSafeStorage({ available: false }), platform: 'win32' });
  assert.equal(store.mode(), 'session-only');
  assert.equal(store.save('secret-token', 'http://127.0.0.1:4000'), 'session-only');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(store.load('http://127.0.0.1:4000'), 'secret-token', 'still usable while the app runs');
  assert.equal(createTokenStore({ dir, safeStorage: fakeSafeStorage({ available: false }), platform: 'win32' }).load('http://127.0.0.1:4000'), null);
});

test('the Linux "basic_text" backend is not treated as encryption', () => {
  const dir = tmp();
  const store = createTokenStore({ dir, safeStorage: fakeSafeStorage({ backend: 'basic_text' }), platform: 'linux' });
  assert.equal(store.mode(), 'session-only');
  store.save('secret-token', 'http://127.0.0.1:4000');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(createTokenStore({ dir, safeStorage: fakeSafeStorage({ backend: 'gnome_libsecret' }), platform: 'linux' }).mode(), 'encrypted');
});

test('a stale encrypted file is removed when encryption stops being available; a corrupt file yields no token', () => {
  const dir = tmp();
  createTokenStore({ dir, safeStorage: fakeSafeStorage(), platform: 'win32' }).save('t1', 'https://a.example');
  const degraded = createTokenStore({ dir, safeStorage: fakeSafeStorage({ available: false }), platform: 'win32' });
  assert.equal(degraded.load('https://a.example'), null);
  degraded.save('t2', 'https://a.example');
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.writeFileSync(path.join(dir, 'session.bin'), 'garbage');
  assert.equal(createTokenStore({ dir, safeStorage: fakeSafeStorage(), platform: 'win32' }).load('https://a.example'), null);
});

test('action log appends JSON lines, returns newest first and rotates', () => {
  const dir = tmp();
  const log = createActionLog(dir, { maxBytes: 300 });
  for (let i = 0; i < 10; i++) log.append({ action: 'open_dashboard', source: 'ui', ok: true, n: i });
  const recent = log.recent(3);
  assert.equal(recent.length, 3);
  assert.equal(recent[0].n, 9);
  assert.ok(recent[0].at);
  assert.equal(fs.existsSync(`${log.file}.1`), true, 'rotated');
  assert.deepEqual(createActionLog(tmp()).recent(), []);
});
