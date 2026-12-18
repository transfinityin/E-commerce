'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ACTIONS, ACTION_IDS, authorizeAction, isActionEnabled, defaultActionSettings, describeAction } = require('../../src/shared/actions');
const { DEPARTMENT_IDS } = require('../../src/shared/departments');
const { createActionRunner } = require('../../src/main/action-runner');

const settings = (over = {}) => ({ webUrl: 'https://ai.example.com', language: 'en', actions: { ...defaultActionSettings(), ...(over.actions || {}) }, ...('webUrl' in over ? { webUrl: over.webUrl } : {}) });

test('the allowlist is exactly the documented set of actions', () => {
  assert.deepEqual([...ACTION_IDS].sort(), ['copy_last_answer', 'open_approvals', 'open_dashboard', 'open_department', 'open_downloads_folder', 'open_reports', 'show_notification']);
  for (const id of ACTION_IDS) {
    assert.ok(ACTIONS[id].label.en && ACTIONS[id].label.ta, `${id} has bilingual labels`);
    assert.ok(ACTIONS[id].description.en && ACTIONS[id].description.ta);
  }
});

test('nothing outside the allowlist is authorised', () => {
  for (const id of ['run_shell', 'exec', 'open_url', 'open_file', 'approve', 'decide_approval', '__proto__', 'constructor', 'toString', '', null, undefined, 42, {}]) {
    const r = authorizeAction(id, {}, settings());
    assert.equal(r.ok, false, String(id));
    assert.equal(r.code, 'unknown_action');
  }
});

test('each action can be switched off individually', () => {
  for (const id of ACTION_IDS) {
    const off = settings({ actions: { [id]: false } });
    assert.equal(isActionEnabled(id, off), false);
    assert.equal(authorizeAction(id, id === 'open_department' ? { department: 'hr' } : id === 'show_notification' ? { title: 'x' } : {}, off).code, 'disabled');
    for (const other of ACTION_IDS.filter((x) => x !== id)) assert.equal(isActionEnabled(other, off), true);
  }
  assert.equal(isActionEnabled('open_dashboard', {}), false, 'missing settings = not enabled');
  assert.equal(isActionEnabled('open_dashboard', { actions: { open_dashboard: 'true' } }), false, 'only a real boolean true enables');
});

test('web actions always resolve to a fixed path on the configured web origin', () => {
  assert.equal(authorizeAction('open_dashboard', {}, settings()).url, 'https://ai.example.com/app/dashboard');
  assert.equal(authorizeAction('open_approvals', {}, settings()).url, 'https://ai.example.com/app/approvals');
  assert.equal(authorizeAction('open_reports', {}, settings()).url, 'https://ai.example.com/app/reports');
  for (const id of DEPARTMENT_IDS) assert.equal(authorizeAction('open_department', { department: id }, settings()).url, `https://ai.example.com/app/departments/${id}`);
});

test('parameters cannot smuggle a URL, a path or extra fields', () => {
  assert.equal(authorizeAction('open_dashboard', { url: 'https://evil.com' }, settings()).code, 'bad_params');
  assert.equal(authorizeAction('open_dashboard', { path: '/admin' }, settings()).code, 'bad_params');
  for (const dep of ['../../etc', 'hr/../../x', 'https://evil.com', 'HR', '', null, 5, ['hr'], 'hr?x=1']) assert.equal(authorizeAction('open_department', { department: dep }, settings()).code, 'bad_params', String(dep));
  assert.equal(authorizeAction('open_department', { department: 'hr', url: 'x' }, settings()).code, 'bad_params');
  assert.equal(authorizeAction('open_downloads_folder', { path: 'C:\\Windows' }, settings()).code, 'bad_params');
  assert.equal(authorizeAction('copy_last_answer', { text: 'anything' }, settings()).code, 'bad_params');
  assert.equal(authorizeAction('open_dashboard', {}, settings({ webUrl: 'javascript:alert(1)' })).code, 'bad_params');
});

test('show_notification needs a title and trims long or control-character text', () => {
  assert.equal(authorizeAction('show_notification', {}, settings()).code, 'bad_params');
  const r = authorizeAction('show_notification', { title: `A\u0000B${'x'.repeat(500)}`, body: 'y'.repeat(900) }, settings());
  assert.equal(r.ok, true);
  assert.equal(r.params.title.length, 120);
  assert.equal(r.params.title.includes('\u0000'), false);
  assert.equal(r.params.body.length, 400);
});

test('describeAction is bilingual', () => {
  assert.match(describeAction('open_department', { department: 'finance' }, 'en'), /Finance/);
  assert.match(describeAction('open_approvals', {}, 'ta'), /[\u0B80-\u0BFF]/);
});

test('department list matches the platform (when the monorepo file is present)', (t) => {
  const file = path.join(__dirname, '..', '..', '..', '..', 'packages', 'shared', 'src', 'departments.ts');
  if (!fs.existsSync(file)) return t.skip('monorepo not present');
  const ids = [...fs.readFileSync(file, 'utf8').matchAll(/\{ id: '([a-z]+)'/g)].map((m) => m[1]);
  assert.deepEqual(DEPARTMENT_IDS, ids);
  return undefined;
});

// ---------------- runner (with fake operating-system functions) ----------------
function harness(over = {}) {
  const calls = [];
  const logged = [];
  const state = { settings: settings(over), lastAnswer: over.lastAnswer ?? 'Sales today: 12,000 INR' };
  const os = {
    openExternal: async (url) => calls.push(['openExternal', url]),
    openPath: async (p) => (calls.push(['openPath', p]), ''),
    writeClipboard: (text) => calls.push(['clipboard', text]),
    showNotification: (n) => calls.push(['notify', n.title, n.body]),
    downloadsPath: () => 'C:\\Users\\founder\\Downloads',
  };
  const runner = createActionRunner({ os, log: { append: (e) => logged.push(e) }, getSettings: () => state.settings, getLastAnswer: () => state.lastAnswer });
  return { runner, calls, logged, state };
}

test('runner executes an enabled action and logs it', async () => {
  const h = harness();
  const r = await h.runner.run('open_department', { department: 'finance' }, 'voice');
  assert.equal(r.ok, true);
  assert.deepEqual(h.calls, [['openExternal', 'https://ai.example.com/app/departments/finance']]);
  assert.equal(h.logged.length, 1);
  assert.deepEqual({ action: h.logged[0].action, source: h.logged[0].source, ok: h.logged[0].ok }, { action: 'open_department', source: 'voice', ok: true });
});

test('runner refuses disabled and unknown actions without touching the OS, and logs the refusal', async () => {
  const h = harness({ actions: { open_dashboard: false } });
  assert.equal((await h.runner.run('open_dashboard', {}, 'typed')).code, 'disabled');
  assert.equal((await h.runner.run('run_shell', { cmd: 'calc.exe' }, 'typed')).code, 'unknown_action');
  assert.equal((await h.runner.run('open_department', { department: '../x' }, 'typed')).code, 'bad_params');
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.logged.map((l) => [l.ok, l.code]), [[false, 'disabled'], [false, 'unknown_action'], [false, 'bad_params']]);
});

test('copy copies only the last answer held by the main process; downloads opens only the Downloads folder', async () => {
  const h = harness();
  await h.runner.run('copy_last_answer', {}, 'ui');
  await h.runner.run('open_downloads_folder', {}, 'ui');
  assert.deepEqual(h.calls, [['clipboard', 'Sales today: 12,000 INR'], ['openPath', 'C:\\Users\\founder\\Downloads']]);
  const empty = harness({ lastAnswer: '' });
  assert.equal((await empty.runner.run('copy_last_answer', {}, 'ui')).code, 'nothing_to_copy');
  assert.deepEqual(empty.calls, []);
});

test('notification text is shown but not written to the local log', async () => {
  const h = harness();
  await h.runner.run('show_notification', { title: 'Approval needed: pay supplier', body: 'INR 40,000' }, 'system');
  assert.deepEqual(h.calls, [['notify', 'Approval needed: pay supplier', 'INR 40,000']]);
  assert.equal(JSON.stringify(h.logged).includes('40,000'), false);
  assert.equal(JSON.stringify(h.logged).includes('supplier'), false);
});

test('an OS failure is reported and logged, not thrown', async () => {
  const h = harness();
  h.runner = createActionRunner({ os: { openExternal: async () => { throw new Error('no browser'); } }, log: { append: (e) => h.logged.push(e) }, getSettings: () => h.state.settings, getLastAnswer: () => '' });
  const r = await h.runner.run('open_dashboard', {}, 'tray');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'failed');
  assert.equal(h.logged.at(-1).code, 'failed');
});
