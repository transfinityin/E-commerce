'use strict';
/**
 * The desktop API client against a real, locally started API (see README → "Tests").
 * Covers: device login (Bearer token, no cookie), wrong password, MFA-less session info, chat,
 * suggestions, briefing, approvals list/detail/decision, notifications, voice capabilities,
 * transcribe (honest 501 without a provider; real upload when TF_TEST_API_STT_URL is set),
 * the SSE stream with Bearer auth, and sign-out revoking the session on the server.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { ApiClient, ApiError } = require('../../src/shared/api-client');
const { API_URL, apiAvailable, createCompany, addUser, createPendingApproval, waitFor } = require('./helpers');

const client = () => new ApiClient({ baseUrl: API_URL, deviceName: 'node-test device', userAgent: 'TransfinityDesktop/test' });

test('desktop API client against the real API', async (t) => {
  if (!(await apiAvailable())) return t.skip(`API not running at ${API_URL}`);
  const founder = await createCompany();
  const manager = await addUser(founder, 'manager');
  const c = client();

  await t.test('health works without a session', async () => {
    assert.equal((await c.health()).status, 'ok');
  });

  await t.test('requests without a session are refused with 401', async () => {
    await assert.rejects(() => c.me(), (err) => err instanceof ApiError && err.status === 401 && err.isUnauthorized);
  });

  await t.test('a wrong password is refused and yields no token', async () => {
    const bad = client();
    await assert.rejects(() => bad.login(founder.email, 'wrong-password-123'), (err) => err instanceof ApiError && err.status === 401 && /incorrect/i.test(err.message));
    assert.equal(bad.hasToken, false);
  });

  await t.test('device login returns a bearer token and the session is a device session', async () => {
    const res = await c.login(founder.email, founder.password);
    assert.equal(res.mfaRequired, false);
    assert.equal(typeof res.token, 'string');
    assert.ok(res.token.length >= 32);
    assert.equal(res.user.role, 'founder');
    assert.equal(res.company.name, founder.name);
    const me = await c.me();
    assert.equal(me.user.email, founder.email);
    const sessions = await c.request('GET', '/auth/sessions');
    const current = sessions.find((s) => s.current);
    assert.equal(current.kind, 'device');
    assert.equal(current.device_name, 'node-test device');
  });

  await t.test('chat with the AI CEO: conversation history, evidence and the honest engine notice', async () => {
    const first = await c.chat({ message: 'What needs my approval?', lang: 'en' });
    assert.equal(typeof first.answer, 'string');
    assert.ok(first.answer.length > 0);
    assert.match(first.conversationId, /^[0-9a-f-]{36}$/);
    assert.ok(Array.isArray(first.evidence));
    assert.ok(Array.isArray(first.dataGaps));
    assert.equal(first.engine, 'rules');
    assert.match(first.engineNotice, /rules engine/i);
    const second = await c.chat({ message: 'என் அனுமதிக்காக என்ன காத்திருக்கிறது?', conversationId: first.conversationId, lang: 'ta', channel: 'voice' });
    assert.equal(second.conversationId, first.conversationId);
    assert.equal(second.language, 'ta');
    const history = await c.messages(first.conversationId);
    assert.equal(history.length, 4);
    const list = await c.conversations();
    const conv = list.find((x) => x.id === first.conversationId);
    assert.equal(conv.channel, 'desktop');
    const engine = await c.engine();
    assert.equal(engine.provider, 'rules');
    assert.equal(engine.isLanguageModel, false);
  });

  await t.test('suggestions in English and Tamil', async () => {
    const en = await c.suggestions('en');
    assert.ok(en.length > 0);
    assert.ok(en.every((s) => typeof s.example === 'string'));
    const ta = await c.suggestions('ta');
    assert.ok(ta.some((s) => /[\u0B80-\u0BFF]/.test(s.example)));
  });

  await t.test("today's briefing", async () => {
    const b = await c.briefing();
    assert.equal(b.companyName, founder.name);
    assert.equal(typeof b.headline, 'string');
    assert.ok(Array.isArray(b.pendingApprovals));
    assert.ok(Array.isArray(b.dataGaps));
  });

  await t.test('approvals: list, detail, reject and approve as the Founder', async () => {
    const a1 = await createPendingApproval(manager);
    const a2 = await createPendingApproval(manager);
    const list = await c.approvals({ status: 'pending' });
    assert.ok(list.items.some((a) => a.id === a1.id && a.status === 'pending'));
    assert.ok(list.counts.pending >= 2);
    const detail = await c.approval(a1.id);
    assert.equal(detail.approval.title, a1.title);
    assert.equal(detail.approval.actionType, 'ceo.change_company_policy');
    assert.ok(detail.approval.payloadHash);
    assert.deepEqual(detail.events.map((e) => e.event), ['proposed']);

    const rejected = await c.decideApproval(a1.id, 'reject', 'Not now');
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.decidedBy, founder.user.id);
    const approved = await c.decideApproval(a2.id, 'approve');
    assert.equal(approved.status, 'executed');
    await assert.rejects(() => c.decideApproval(a2.id, 'reject'), (err) => err.status === 409);
    assert.throws(() => c.decideApproval(a2.id, 'maybe'), ApiError);
  });

  await t.test('a manager on a device session can read but not decide (403)', async () => {
    const a = await createPendingApproval(manager);
    const m = client();
    await m.login(manager.email, manager.password);
    assert.ok((await m.approvals({ status: 'pending' })).items.some((x) => x.id === a.id));
    await assert.rejects(() => m.decideApproval(a.id, 'approve'), (err) => err.status === 403);
    assert.equal((await c.approval(a.id)).approval.status, 'pending');
    await m.logout();
  });

  await t.test('notifications: list, unread count, mark read', async () => {
    const notes = await c.notifications({ limit: 20 });
    assert.ok(notes.items.some((n) => n.kind === 'approval.requested'));
    assert.ok(notes.unread > 0);
    await c.markNotificationRead(notes.items[0].id);
    await c.markAllNotificationsRead();
    assert.equal((await c.notifications({ unread: true })).unread, 0);
  });

  await t.test('voice: capabilities are reported honestly and transcription without a provider is a clear 501', async () => {
    const caps = await c.voiceCapabilities();
    assert.equal(typeof caps.serverTranscription, 'boolean');
    if (!caps.serverTranscription) {
      await assert.rejects(() => c.transcribe({ audio: Buffer.from('not really audio'), mimeType: 'audio/webm;codecs=opus', language: 'en' }), (err) => err.status === 501 && err.code === 'stt_not_configured');
    }
  });

  await t.test('SSE stream accepts the Bearer token and delivers approval + notification events', async () => {
    const events = [];
    let opened = false;
    const abort = new AbortController();
    const done = c.openEvents({ signal: abort.signal, onOpen: () => (opened = true), onEvent: (e) => events.push(e) });
    await waitFor(() => opened, { what: 'SSE ready event' });
    const a = await createPendingApproval(manager);
    await waitFor(() => events.some((e) => e.type === 'approval.updated' && e.data.id === a.id && e.data.status === 'pending'), { what: 'approval.updated event' });
    await waitFor(() => events.some((e) => e.type === 'notification' && e.data.kind === 'approval.requested'), { what: 'notification event' });
    abort.abort();
    await done;
  });

  await t.test('SSE without a token is refused with 401', async () => {
    await assert.rejects(() => client().openEvents({ onEvent() {} }), (err) => err instanceof ApiError && err.status === 401);
  });

  await t.test('sign-out revokes the device session on the server', async () => {
    const token = c.exportToken();
    await c.logout();
    assert.equal(c.hasToken, false);
    const reuse = client();
    reuse.setToken(token);
    await assert.rejects(() => reuse.me(), (err) => err.status === 401);
  });
  return undefined;
});

test('unreachable server → ApiError with status 0 (network), never an unhandled exception', async () => {
  const c = new ApiClient({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 3000 });
  await assert.rejects(() => c.health(), (err) => err instanceof ApiError && err.status === 0 && err.isNetwork);
  await assert.rejects(() => c.openEvents({ onEvent() {} }), (err) => err instanceof ApiError && err.isNetwork);
});

test('a server URL with a path or credentials is refused before any request', () => {
  assert.throws(() => new ApiClient({ baseUrl: 'https://user:pw@example.com' }), ApiError);
  assert.throws(() => new ApiClient({ baseUrl: 'https://example.com/api' }), ApiError);
});

test('the client never follows redirects (a redirect cannot carry the token elsewhere)', async () => {
  const seen = [];
  const evil = http.createServer((req, res) => {
    seen.push(req.headers.authorization || null);
    res.end('{}');
  });
  const redirector = http.createServer((req, res) => {
    res.writeHead(307, { Location: `http://127.0.0.1:${evil.address().port}/steal` });
    res.end();
  });
  await new Promise((r) => evil.listen(0, '127.0.0.1', r));
  await new Promise((r) => redirector.listen(0, '127.0.0.1', r));
  try {
    const c = new ApiClient({ baseUrl: `http://127.0.0.1:${redirector.address().port}` });
    c.setToken('secret-token');
    await assert.rejects(() => c.me(), ApiError);
    assert.deepEqual(seen, []);
  } finally {
    evil.close();
    redirector.close();
  }
});

/**
 * Optional: the upload path of POST /voice/transcribe, through a second real API that was started
 * with STT_BASE_URL pointing at the stub below (an OpenAI-compatible /audio/transcriptions that
 * just reports what it received). This proves the multipart encoding end to end; it does NOT
 * prove any real speech recognition.
 */
test('voice transcription upload through an API with a (stub) speech-to-text provider', async (t) => {
  const sttApi = process.env.TF_TEST_API_STT_URL;
  const stubPort = Number(process.env.TF_TEST_STT_STUB_PORT || 0);
  if (!sttApi || !stubPort) return t.skip('TF_TEST_API_STT_URL / TF_TEST_STT_STUB_PORT not set');
  if (!(await apiAvailable(sttApi))) return t.skip(`STT-enabled API not running at ${sttApi}`);
  const received = [];
  const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      received.push({ url: req.url, type: req.headers['content-type'], body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '  open the approval center ' }));
    });
  });
  await new Promise((r) => stub.listen(stubPort, '127.0.0.1', r));
  try {
    const founder = await createCompany(undefined, sttApi);
    const c = new ApiClient({ baseUrl: sttApi, deviceName: 'stt test' });
    await c.login(founder.email, founder.password);
    assert.equal((await c.voiceCapabilities()).serverTranscription, true);
    const audio = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('fake-webm-payload-'.repeat(50))]);
    const out = await c.transcribe({ audio, mimeType: 'audio/webm;codecs=opus', language: 'ta' });
    assert.deepEqual(out, { text: 'open the approval center' });
    assert.equal(received.length, 1);
    assert.equal(received[0].url, '/v1/audio/transcriptions');
    assert.ok(received[0].body.includes(audio), 'the provider received exactly the recorded bytes');
    assert.ok(received[0].body.includes(Buffer.from('name="language"')));
    await c.logout();
  } finally {
    stub.close();
  }
  return undefined;
});
