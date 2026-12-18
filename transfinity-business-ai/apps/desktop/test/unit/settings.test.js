'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULTS, isValidAccelerator, sanitizeSettings, applySettingsPatch, settingsWarnings } = require('../../src/shared/settings');
const { ACTION_IDS } = require('../../src/shared/actions');

test('defaults: local servers, start with Windows OFF, default hotkey, every action known', () => {
  const s = sanitizeSettings(undefined);
  assert.equal(s.apiUrl, 'http://127.0.0.1:4000');
  assert.equal(s.webUrl, 'http://localhost:3000');
  assert.equal(s.startWithWindows, false);
  assert.equal(s.hotkey, 'Ctrl+Shift+Space');
  assert.equal(s.language, 'en');
  assert.deepEqual(Object.keys(s.actions).sort(), [...ACTION_IDS].sort());
  assert.equal(isValidAccelerator(DEFAULTS.hotkey), true);
});

test('settings never contain secrets and drop unknown keys from disk', () => {
  const s = sanitizeSettings({ password: 'x', token: 'y', apiUrl: 'https://ai.example.com', evil: true });
  assert.equal('password' in s, false);
  assert.equal('token' in s, false);
  assert.equal('evil' in s, false);
  assert.equal(s.apiUrl, 'https://ai.example.com');
});

test('sanitizeSettings replaces corrupted values with defaults', () => {
  const s = sanitizeSettings({ apiUrl: 'javascript:alert(1)', webUrl: 'file:///etc', hotkey: 'A', language: 'fr', speechRate: 99, micEnabled: 'yes', startWithWindows: 1, actions: { open_dashboard: false, run_shell: true }, orbPosition: { x: 'a', y: 2 } });
  assert.equal(s.apiUrl, DEFAULTS.apiUrl);
  assert.equal(s.webUrl, DEFAULTS.webUrl);
  assert.equal(s.hotkey, DEFAULTS.hotkey);
  assert.equal(s.language, 'en');
  assert.equal(s.speechRate, 1);
  assert.equal(s.micEnabled, true);
  assert.equal(s.startWithWindows, false);
  assert.equal(s.actions.open_dashboard, false);
  assert.equal('run_shell' in s.actions, false);
  assert.equal(s.orbPosition, null);
});

test('isValidAccelerator needs a real modifier and exactly one key', () => {
  for (const ok of ['Ctrl+Shift+Space', 'Alt+A', 'Ctrl+Alt+F9', 'Super+Shift+K', 'CommandOrControl+Shift+Space', 'Ctrl+1']) assert.equal(isValidAccelerator(ok), true, ok);
  for (const bad of ['Space', 'A', 'Shift+A', 'Ctrl+', 'Ctrl+Shift', 'Ctrl+Ctrl+A', 'Ctrl+A+B', 'Ctrl+a', 'Ctrl+F25', 'Ctrl+<', '', null, 'Ctrl + Shift + ;']) assert.equal(isValidAccelerator(bad), false, String(bad));
});

test('applySettingsPatch validates every change and reports what changed', () => {
  const base = sanitizeSettings({});
  const ok = applySettingsPatch(base, { language: 'ta', speechRate: 1.25, actions: { open_downloads_folder: false } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.changed.sort(), ['actions', 'language', 'speechRate']);
  assert.equal(ok.settings.actions.open_downloads_folder, false);
  assert.equal(ok.settings.actions.open_dashboard, true, 'other actions keep their value');
  assert.equal(base.language, 'en', 'input is not mutated');

  assert.equal(applySettingsPatch(base, { language: 'en' }).changed.length, 0);
  for (const bad of [{ apiUrl: 'ftp://x' }, { apiUrl: 'https://x.com/path' }, { hotkey: 'Shift+A' }, { speechRate: 3 }, { speechRate: '1' }, { micEnabled: 'true' }, { actions: { run_shell: true } }, { actions: { open_dashboard: 'yes' } }, { token: 'abc' }, { language: 'hi' }, null, []]) {
    const r = applySettingsPatch(base, bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.ok(r.errors.length > 0);
  }
});

test('a partly invalid patch changes nothing', () => {
  const base = sanitizeSettings({});
  const r = applySettingsPatch(base, { language: 'ta', hotkey: 'nope' });
  assert.equal(r.ok, false);
});

test('settingsWarnings warns about a remote server without https only', () => {
  assert.deepEqual(settingsWarnings(sanitizeSettings({})), []);
  const w = settingsWarnings(sanitizeSettings({ apiUrl: 'http://ai.example.com', webUrl: 'https://ai.example.com' }));
  assert.equal(w.length, 1);
  assert.equal(w[0].code, 'insecure_api');
  assert.equal(settingsWarnings(sanitizeSettings({ apiUrl: 'https://ai.example.com', webUrl: 'https://ai.example.com' })).length, 0);
});
