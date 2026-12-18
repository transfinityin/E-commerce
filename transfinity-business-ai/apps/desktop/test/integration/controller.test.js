'use strict';
/**
 * The desktop controller (session + intent routing + approval gate) against a real API, with
 * fake operating-system functions. This is the same controller the Electron main process uses.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createController } = require('../../src/main/controller');
const { createActionRunner } = require('../../src/main/action-runner');
const { createSettingsStore, createTokenStore, createActionLog } = require('../../src/main/stores');
const { ApiClient } = require('../../src/shared/api-client');
const { API_URL, apiAvailable, createCompany, addUser, createPendingApproval, waitFor } = require('./helpers');

function fakeSafeStorage() {
  const xor = (buf) => Buffer.from(buf.map((b) => b ^ 0x5a));
  return { isEncryptionAvailable: () => true, encryptString: (s) => xor(Buffer.from(s, 'utf8')), decryptString: (b) => xor(b).toString('utf8') };
}

function makeApp(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-desktop-ctl-'))) {
  const settingsStore = createSettingsStore(dir);
  settingsStore.save({ ...settingsStore.load(), apiUrl: API_URL, webUrl: 'https://web.example.test' });
  const tokenStore = createTokenStore({ dir, safeStorage: fakeSafeStorage(), platform: 'win32' });
  const actionLog = createActionLog(dir);
  const osCalls = [];
  const confirmations = [];
  const events = [];
  const app = { dir, osCalls, confirmations, events, confirmAnswer: false, states: [] };
  const runner = createActionRunner({
    os: {
      openExternal: async (url) => osCalls.push(['openExternal', url]),
      openPath: async (p) => (osCalls.push(['openPath', p]), ''),
      writeClipboard: (text) => osCalls.push(['clipboard', text]),
      showNotification: (n) => osCalls.push(['notify', n.title, n.body]),
      downloadsPath: () => '/home/test/Downloads',
    },
    log: actionLog,
    getSettings: () => app.controller.getSettings(),
    getLastAnswer: () => app.controller.getLastAnswer(),
  });
  app.controller = createController({
    settingsStore,
    tokenStore,
    actionRunner: runner,
    actionLog,
    deviceName: 'controller test',
    retryDelaysMs: [200],
    confirmDecision: async (input) => {
      confirmations.push(input);
      return app.confirmAnswer;
    },
    onState: (s) => app.states.push(s),
    onEvent: (name, payload) => events.push([name, payload]),
  });
  app.tokenStore = tokenStore;
  app.actionLog = actionLog;
  return app;
}

test('desktop controller against the real API', async (t) => {
  if (!(await apiAvailable())) return t.skip(`API not running at ${API_URL}`);
  const founder = await createCompany();
  const manager = await addUser(founder, 'manager');
  const app = makeApp();
  const ctl = app.controller;
  t.after(() => ctl.dispose());

  await t.test('starts signed out; a wrong password stays signed out', async () => {
    await ctl.init();
    assert.equal(ctl.getState().auth.status, 'signed-out');
    assert.equal(ctl.getState().orb, 'signed-out');
    const bad = await ctl.signIn({ email: founder.email, password: 'wrong-password-1' });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /incorrect/i);
    assert.equal(ctl.getState().auth.status, 'signed-out');
    assert.equal((await ctl.submit({ text: 'How is the business?' })).code, 'signed_out');
  });

  await t.test('sign-in: device session, token encrypted on disk, state never exposes token or password', async () => {
    const res = await ctl.signIn({ email: founder.email, password: founder.password });
    assert.deepEqual(res, { ok: true, mfaRequired: false, tokenPersistence: 'encrypted' });
    const state = ctl.getState();
    assert.equal(state.auth.status, 'signed-in');
    assert.equal(state.auth.user.role, 'founder');
    assert.equal(state.auth.canDecide, true);
    assert.equal(state.auth.company.name, founder.name);
    assert.equal(state.engine.provider, 'rules');
    assert.equal(state.capabilities.serverTranscription, false);
    const token = app.tokenStore.load(API_URL);
    assert.ok(token && token.length >= 32);
    const everything = JSON.stringify([app.states, state, fs.readFileSync(path.join(app.dir, 'settings.json'), 'utf8')]);
    assert.equal(everything.includes(token), false);
    assert.equal(everything.includes(founder.password), false);
    assert.equal(fs.readFileSync(app.tokenStore.file, 'utf8').includes(token), false);
    await waitFor(() => ctl.getState().connection === 'online', { what: 'realtime stream online' });
  });

  await t.test('chat goes to the AI CEO, shows thinking, and remembers the last answer for "copy that"', async () => {
    app.states.length = 0;
    const res = await ctl.submit({ text: 'What needs my approval?', lang: 'en' });
    assert.equal(res.kind, 'chat');
    assert.ok(res.chat.answer.length > 0);
    assert.match(res.chat.engineNotice, /rules engine/i);
    assert.ok(app.states.some((s) => s.activity === 'thinking' && s.orb === 'thinking'));
    assert.equal(ctl.getState().activity, 'idle');
    const follow = await ctl.submit({ text: 'And what about sales today?', conversationId: res.chat.conversationId, viaVoice: true });
    assert.equal(follow.chat.conversationId, res.chat.conversationId);
    assert.equal((await ctl.submit({ text: 'x', conversationId: 'not-a-uuid' })).code, 'bad_request');

    const copy = await ctl.submit({ text: 'copy that' });
    assert.equal(copy.kind, 'action');
    assert.equal(copy.result.ok, true);
    assert.deepEqual(app.osCalls.at(-1), ['clipboard', follow.chat.answer]);
  });

  await t.test('typed/spoken commands run only permitted, enabled actions on the configured web origin', async () => {
    app.osCalls.length = 0;
    const open = await ctl.submit({ text: 'open the approval center', viaVoice: true });
    assert.equal(open.kind, 'action');
    assert.deepEqual(app.osCalls, [['openExternal', 'https://web.example.test/app/approvals']]);
    assert.equal((await ctl.submit({ text: 'நிதி பக்கத்தை திற' })).result.ok, true);
    assert.deepEqual(app.osCalls.at(-1), ['openExternal', 'https://web.example.test/app/departments/finance']);

    await ctl.updateSettings({ actions: { open_dashboard: false } });
    app.osCalls.length = 0;
    const off = await ctl.submit({ text: 'open dashboard' });
    assert.equal(off.result.ok, false);
    assert.equal(off.result.code, 'disabled');
    assert.deepEqual(app.osCalls, []);
    assert.equal((await ctl.runAction({ id: 'run_shell', params: { cmd: 'calc' } })).code, 'unknown_action');
    const log = app.actionLog.recent(10);
    assert.ok(log.some((l) => l.action === 'open_approvals' && l.source === 'voice' && l.ok));
    assert.ok(log.some((l) => l.action === 'open_dashboard' && l.ok === false && l.code === 'disabled'));
    assert.ok(log.some((l) => l.action === 'run_shell' && l.code === 'unknown_action'));
  });

  let pending;
  await t.test('a new approval request arrives live: attention state + desktop notification', async () => {
    app.osCalls.length = 0;
    const before = ctl.getState().pendingApprovals;
    pending = await createPendingApproval(manager);
    await waitFor(() => ctl.getState().pendingApprovals === before + 1, { what: 'pending approvals count over SSE' });
    assert.equal(ctl.getState().orb, 'attention');
    await waitFor(() => app.osCalls.some((c) => c[0] === 'notify' && c[1] === `Approval needed: ${pending.title}`), { what: 'native notification' });
    assert.ok(app.events.some(([name, p]) => name === 'approvals-changed' && p.id === pending.id));
    const list = await ctl.listApprovals();
    assert.ok(list.items.some((a) => a.id === pending.id));
  });

  await t.test('saying or typing "approve" decides nothing — it only opens the review', async () => {
    for (const text of ['approve', 'yes approve it', 'அனுமதி கொடு', `approve ${pending.title}`.slice(0, 60)]) {
      const res = await ctl.submit({ text, viaVoice: true });
      assert.equal(res.kind, 'review', text);
    }
    assert.equal(app.confirmations.length, 0, 'no confirmation was even requested');
    assert.equal((await ctl.getApproval({ id: pending.id })).approval.status, 'pending');
  });

  await t.test('a decision needs the explicit confirmation of that exact approval; "no" sends nothing', async () => {
    app.confirmAnswer = false;
    const res = await ctl.decide({ id: pending.id, decision: 'approve' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'not_confirmed');
    assert.equal(app.confirmations.length, 1);
    assert.equal(app.confirmations[0].approval.id, pending.id);
    assert.equal(app.confirmations[0].approval.title, pending.title);
    assert.equal(app.confirmations[0].decision, 'approve');
    assert.equal((await ctl.getApproval({ id: pending.id })).approval.status, 'pending');
    assert.equal((await ctl.decide({ id: pending.id, decision: 'maybe' })).code, 'bad_request');
    assert.equal((await ctl.decide({ id: 'x', decision: 'approve' })).code, 'bad_request');
    assert.equal(app.confirmations.length, 1);
  });

  await t.test('after confirmation the Founder\'s Yes is sent, executed and reflected live', async () => {
    app.confirmAnswer = true;
    const res = await ctl.decide({ id: pending.id, decision: 'approve', note: 'Agreed from the desktop' });
    assert.equal(res.ok, true);
    assert.equal(res.approval.status, 'executed');
    assert.equal(res.approval.decidedBy, founder.user.id);
    assert.equal(res.approval.decisionNote, 'Agreed from the desktop');
    const again = await ctl.decide({ id: pending.id, decision: 'reject' });
    assert.equal(again.code, 'conflict');
    assert.equal(app.confirmations.length, 2, 'an already decided request does not even ask');
    await waitFor(async () => (await ctl.listApprovals()).items.every((a) => a.id !== pending.id), { what: 'approval leaves the pending list' });
    const logged = app.actionLog.recent(20).filter((l) => l.action === 'approval_decision');
    assert.ok(logged.some((l) => l.ok === false && l.code === 'not_confirmed'));
    assert.ok(logged.some((l) => l.ok === true && l.decision === 'approve' && l.status === 'executed'));
  });

  await t.test('a manager can read approvals but the app refuses to send a decision (no confirmation shown)', async () => {
    const a = await createPendingApproval(manager);
    const m = makeApp();
    t.after(() => m.controller.dispose());
    await m.controller.signIn({ email: manager.email, password: manager.password });
    assert.equal(m.controller.getState().auth.canDecide, false);
    assert.ok((await m.controller.listApprovals()).items.some((x) => x.id === a.id));
    m.confirmAnswer = true;
    const res = await m.controller.decide({ id: a.id, decision: 'approve' });
    assert.equal(res.code, 'forbidden');
    assert.equal(m.confirmations.length, 0);
    assert.equal(m.controller.getState().orb === 'attention', false, 'attention is for the Founder');
    assert.equal((await ctl.getApproval({ id: a.id })).approval.status, 'pending');
    await m.controller.signOut();
  });

  await t.test('briefing, suggestions, notifications through the controller', async () => {
    const b = await ctl.getBriefing();
    assert.equal(b.ok, true);
    assert.equal(b.data.companyName, founder.name);
    assert.ok((await ctl.getSuggestions({ lang: 'ta' })).data.length > 0);
    const notes = await ctl.listNotifications();
    assert.ok(notes.data.items.length > 0);
    await ctl.markAllNotificationsRead();
    await waitFor(() => ctl.getState().unreadNotifications === 0, { what: 'unread count reset' });
  });

  await t.test('voice input is refused honestly: no server provider, or microphone switched off', async () => {
    const res = await ctl.transcribe({ audio: Buffer.from('abc'), mimeType: 'audio/webm', lang: 'en' });
    assert.equal(res.code, 'stt_not_configured');
    assert.match(res.message, /speech-to-text provider/i);
    assert.equal(ctl.setActivity('listening').ok, true);
    assert.equal(ctl.getState().orb, 'listening');
    await ctl.updateSettings({ micEnabled: false });
    assert.equal(ctl.getState().activity, 'idle', 'switching the microphone off stops listening');
    assert.equal(ctl.setActivity('listening').code, 'mic_disabled');
    assert.equal((await ctl.transcribe({ audio: Buffer.from('abc'), mimeType: 'audio/webm' })).code, 'mic_disabled');
    assert.equal(ctl.setActivity('thinking').ok, false, 'the renderer cannot fake "thinking"');
    await ctl.updateSettings({ micEnabled: true });
  });

  await t.test('the session is restored from the encrypted store after a restart', async () => {
    const second = makeApp(app.dir);
    t.after(() => second.controller.dispose());
    await second.controller.init();
    const s = second.controller.getState();
    assert.equal(s.auth.status, 'signed-in');
    assert.equal(s.auth.user.email, founder.email);
    second.controller.dispose();
  });

  await t.test('a session revoked on the server signs the app out locally', async () => {
    const third = makeApp();
    t.after(() => third.controller.dispose());
    await third.controller.signIn({ email: founder.email, password: founder.password });
    const admin = new ApiClient({ baseUrl: API_URL });
    admin.setToken(third.tokenStore.load(API_URL));
    const current = (await admin.request('GET', '/auth/sessions')).find((x) => x.current);
    await admin.request('DELETE', `/auth/sessions/${current.id}`);
    const res = await third.controller.listApprovals();
    assert.equal(res.ok, false);
    assert.equal(third.controller.getState().auth.status, 'signed-out');
    assert.equal(third.controller.getState().lastError.code, 'session_ended');
    assert.equal(third.tokenStore.load(API_URL), null);
    assert.equal(fs.existsSync(third.tokenStore.file), false);
  });

  await t.test('changing the server address signs out first (the token never follows to another server)', async () => {
    const fourth = makeApp();
    t.after(() => fourth.controller.dispose());
    await fourth.controller.signIn({ email: founder.email, password: founder.password });
    const token = fourth.tokenStore.load(API_URL);
    const res = await fourth.controller.updateSettings({ apiUrl: 'https://other.example.test' });
    assert.equal(res.ok, true);
    assert.match(res.notes.join(' '), /signed out/i);
    assert.equal(fourth.controller.getState().auth.status, 'signed-out');
    assert.equal(fourth.tokenStore.load('https://other.example.test'), null);
    const reuse = new ApiClient({ baseUrl: API_URL });
    reuse.setToken(token);
    await assert.rejects(() => reuse.me(), (err) => err.status === 401);
    assert.equal((await fourth.controller.updateSettings({ apiUrl: 'ftp://x' })).ok, false);
  });

  await t.test('sign-out revokes the session on the server and removes it from disk', async () => {
    const token = app.tokenStore.load(API_URL);
    const res = await ctl.signOut();
    assert.deepEqual(res, { ok: true, revokedOnServer: true });
    assert.equal(ctl.getState().auth.status, 'signed-out');
    assert.equal(fs.existsSync(app.tokenStore.file), false);
    const reuse = new ApiClient({ baseUrl: API_URL });
    reuse.setToken(token);
    await assert.rejects(() => reuse.me(), (err) => err.status === 401);
  });
  return undefined;
});

test('offline start: a stored session waits and reports "offline" instead of failing or signing out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-desktop-off-'));
  const settingsStore = createSettingsStore(dir);
  settingsStore.save({ ...settingsStore.load(), apiUrl: 'http://127.0.0.1:9' });
  const tokenStore = createTokenStore({ dir, safeStorage: fakeSafeStorage(), platform: 'win32' });
  tokenStore.save('some-stored-token', 'http://127.0.0.1:9');
  const ctl = createController({ settingsStore, tokenStore, actionRunner: { run: async () => ({ ok: true }) }, actionLog: { append() {}, recent: () => [] }, confirmDecision: async () => false, retryDelaysMs: [60000] });
  await ctl.init();
  const s = ctl.getState();
  assert.equal(s.auth.status, 'restoring');
  assert.equal(s.connection, 'offline');
  assert.equal(s.orb, 'offline');
  assert.equal(tokenStore.load('http://127.0.0.1:9'), 'some-stored-token', 'the session is kept for when the server is back');
  assert.equal((await ctl.decide({ id: '00000000-0000-4000-8000-000000000000', decision: 'approve' })).code, 'signed_out');
  ctl.dispose();
});
