'use strict';
/**
 * The assistant's brain on the desktop side: session, backend calls, realtime stream, intent
 * routing and the approval-decision gate. No Electron import — everything that touches the
 * operating system is injected — so the same code is driven by integration tests against a
 * real API (test/integration/controller.test.js).
 *
 * Founder approval rules enforced here (the server enforces them again):
 *   - only a signed-in Founder can send a decision;
 *   - a decision is sent ONLY after `confirmDecision` returned true for that exact approval,
 *     which in the app is a native confirmation dialog showing title and scope;
 *   - there is no code path that decides without that confirmation: a typed or spoken
 *     "approve" is routed to `review`, which only opens the approval for reading.
 */
const { ApiClient, ApiError } = require('../shared/api-client');
const { matchPhrase } = require('../shared/matcher');
const { applySettingsPatch, settingsWarnings } = require('../shared/settings');
const { parseServerUrl, safeNotificationPath } = require('../shared/urls');

const ACTIVITIES = ['idle', 'listening', 'thinking', 'speaking'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function publicError(err) {
  if (err instanceof ApiError) return { ok: false, code: err.code, status: err.status, message: err.message };
  return { ok: false, code: 'internal', status: 0, message: 'Something went wrong inside the desktop app.' };
}

/**
 * @param {object} deps
 * @param {{load():object, save(s:object):{ok:boolean}}} deps.settingsStore
 * @param {{load(origin:string):string|null, save(token:string, origin:string):string, clear():void, mode():string}} deps.tokenStore
 * @param {{run(id:string, params:object, source:string, extra?:object):Promise<object>}} deps.actionRunner
 * @param {{append(e:object):void, recent(n?:number):object[]}} deps.actionLog
 * @param {(input:{approval:object, decision:'approve'|'reject', note:string}) => Promise<boolean>} deps.confirmDecision
 * @param {(state:object)=>void} [deps.onState]
 * @param {(name:string, payload:object)=>void} [deps.onEvent]
 * @param {(changed:string[], next:object, prev:object)=>Promise<{ok:boolean, error?:string, revert?:string[]}>} [deps.applySideEffects]
 */
function createController(deps) {
  const { settingsStore, tokenStore, actionRunner, actionLog, confirmDecision } = deps;
  const emitState = deps.onState || (() => {});
  const emitEvent = deps.onEvent || (() => {});
  const retryDelays = deps.retryDelaysMs || [2000, 4000, 8000, 15000, 30000, 60000];

  let settings = settingsStore.load();
  let client = null;
  let auth = { status: 'signed-out', user: null, company: null };
  let connection = 'idle'; // idle | connecting | online | offline
  let activity = 'idle';
  let pendingApprovals = 0;
  let unreadNotifications = 0;
  let capabilities = { serverTranscription: null };
  let engine = null;
  let tokenPersistence = tokenStore.mode();
  let lastAnswer = '';
  let streamAbort = null;
  let streamGeneration = 0;
  let retryTimer = null;
  let disposed = false;
  let lastError = null;

  function makeClient() {
    return new ApiClient({ baseUrl: settings.apiUrl, fetchImpl: deps.fetchImpl, deviceName: deps.deviceName, userAgent: deps.userAgent });
  }

  function orbState() {
    if (auth.status === 'signed-out' || auth.status === 'mfa') return 'signed-out';
    if (connection === 'offline' || auth.status === 'restoring') return 'offline';
    if (activity !== 'idle') return activity;
    if (pendingApprovals > 0 && auth.user && auth.user.role === 'founder') return 'attention';
    return 'idle';
  }

  /** Everything the windows may know. Never contains the token or a password. */
  function getState() {
    const user = auth.user ? { id: auth.user.id, name: auth.user.name, email: auth.user.email, role: auth.user.role } : null;
    const company = auth.company
      ? { id: auth.company.id, name: auth.company.name, currency: auth.company.currency, language: auth.company.language, emergencyStop: Boolean(auth.company.emergency_stop), emergencyStopReason: auth.company.emergency_stop_reason || null }
      : null;
    return {
      auth: { status: auth.status, user, company, canDecide: Boolean(user && user.role === 'founder') },
      connection,
      activity,
      orb: orbState(),
      pendingApprovals,
      unreadNotifications,
      capabilities,
      engine,
      tokenPersistence,
      settings,
      warnings: settingsWarnings(settings),
      lastError,
    };
  }

  function changed() {
    if (!disposed) emitState(getState());
  }

  function setActivityInternal(next) {
    if (activity !== next) {
      activity = next;
      changed();
    }
  }

  // ------------------------------------------------------------------------------------------
  // session
  // ------------------------------------------------------------------------------------------
  function resetSession() {
    stopStream();
    auth = { status: 'signed-out', user: null, company: null };
    connection = 'idle';
    activity = 'idle';
    pendingApprovals = 0;
    unreadNotifications = 0;
    capabilities = { serverTranscription: null };
    engine = null;
    lastAnswer = '';
    client = null;
  }

  /** The server said 401: the session was revoked or expired. Forget it locally. */
  function handleUnauthorized() {
    tokenStore.clear();
    resetSession();
    lastError = { code: 'session_ended', message: 'Your session ended. Please sign in again.' };
    changed();
  }

  async function guarded(fn) {
    if (auth.status !== 'signed-in' || !client) return { ok: false, code: 'signed_out', status: 401, message: 'Sign in first.' };
    try {
      return { ok: true, data: await fn(client) };
    } catch (err) {
      if (err instanceof ApiError && err.isUnauthorized) handleUnauthorized();
      else if (err instanceof ApiError && err.isNetwork && connection === 'online') {
        connection = 'offline';
        changed();
      }
      return publicError(err);
    }
  }

  async function completeSignIn(user, company) {
    auth = { status: 'signed-in', user, company };
    lastError = null;
    tokenPersistence = tokenStore.save(client.exportToken(), client.origin);
    connection = 'connecting';
    changed();
    startStream();
    await refreshMeta();
  }

  async function refreshMeta() {
    if (auth.status !== 'signed-in' || !client) return;
    const c = client;
    const results = await Promise.allSettled([c.approvals({ status: 'pending', limit: 100 }), c.notifications({ unread: true, limit: 1 }), c.voiceCapabilities(), c.engine()]);
    if (c !== client) return;
    const [ap, no, vc, en] = results;
    if (ap.status === 'fulfilled') pendingApprovals = ap.value.items.filter((a) => a.status === 'pending').length;
    if (no.status === 'fulfilled') unreadNotifications = no.value.unread;
    if (vc.status === 'fulfilled') capabilities = { serverTranscription: Boolean(vc.value.serverTranscription) };
    if (en.status === 'fulfilled') engine = { provider: en.value.provider, model: en.value.model, isLanguageModel: Boolean(en.value.isLanguageModel), notice: en.value.notice || null };
    const unauthorized = results.find((r) => r.status === 'rejected' && r.reason instanceof ApiError && r.reason.isUnauthorized);
    if (unauthorized) return handleUnauthorized();
    changed();
  }

  /** Start-up: restore an encrypted session if there is one for the configured server. */
  async function init() {
    const origin = parseServerUrl(settings.apiUrl);
    const token = origin.ok ? tokenStore.load(origin.origin) : null;
    if (!token) {
      changed();
      return;
    }
    client = makeClient();
    client.setToken(token);
    auth = { status: 'restoring', user: null, company: null };
    connection = 'connecting';
    changed();
    await restore();
  }

  async function restore(attempt = 0) {
    if (disposed || auth.status !== 'restoring' || !client) return;
    try {
      const me = await client.me();
      if (me.mfaRequired) return handleUnauthorized(); // a half-finished MFA sign-in is never resumed
      await completeSignIn(me.user, me.company);
    } catch (err) {
      if (err instanceof ApiError && err.isUnauthorized) return handleUnauthorized();
      connection = 'offline';
      changed();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => restore(attempt + 1), retryDelays[Math.min(attempt, retryDelays.length - 1)]);
      if (retryTimer.unref) retryTimer.unref();
    }
  }

  async function signIn({ email, password }) {
    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) return { ok: false, code: 'bad_request', message: 'Enter your email and password.' };
    if (email.length > 200 || password.length > 200) return { ok: false, code: 'bad_request', message: 'Email or password is too long.' };
    resetSession();
    tokenStore.clear();
    try {
      client = makeClient();
      const res = await client.login(email.trim(), password);
      if (res.mfaRequired) {
        // Not persisted until the second factor is verified.
        auth = { status: 'mfa', user: { name: res.user && res.user.name, email: res.user && res.user.email, role: null, id: null }, company: null };
        changed();
        return { ok: true, mfaRequired: true };
      }
      await completeSignIn(res.user, res.company);
      return { ok: true, mfaRequired: false, tokenPersistence };
    } catch (err) {
      resetSession();
      changed();
      return publicError(err);
    }
  }

  async function verifyMfa({ code }) {
    if (auth.status !== 'mfa' || !client) return { ok: false, code: 'bad_request', message: 'Sign in first.' };
    if (typeof code !== 'string' || !/^[0-9A-Za-z -]{6,12}$/.test(code.trim())) return { ok: false, code: 'bad_request', message: 'Enter the 6-digit code from your authenticator app.' };
    try {
      const res = await client.verifyMfa(code.trim().replace(/\s/g, ''));
      await completeSignIn(res.user, res.company);
      return { ok: true, tokenPersistence };
    } catch (err) {
      if (err instanceof ApiError && err.isUnauthorized && err.code === 'unauthorized' && !/code/i.test(err.message)) {
        resetSession();
        changed();
      }
      return publicError(err);
    }
  }

  /** Revokes the device session on the server, then forgets it locally (even when the server is unreachable). */
  async function signOut() {
    const c = client;
    stopStream();
    let revoked = false;
    if (c && c.hasToken) {
      try {
        await c.logout();
        revoked = true;
      } catch {
        revoked = false;
      }
    }
    tokenStore.clear();
    resetSession();
    lastError = null;
    changed();
    return { ok: true, revokedOnServer: revoked };
  }

  // ------------------------------------------------------------------------------------------
  // realtime stream
  // ------------------------------------------------------------------------------------------
  function stopStream() {
    streamGeneration += 1;
    clearTimeout(retryTimer);
    retryTimer = null;
    if (streamAbort) streamAbort.abort();
    streamAbort = null;
  }

  function startStream() {
    stopStream();
    const generation = streamGeneration;
    const c = client;
    let attempt = 0;

    const loop = async () => {
      if (disposed || generation !== streamGeneration || !c) return;
      const abort = new AbortController();
      streamAbort = abort;
      let failure = null;
      try {
        await c.openEvents({
          signal: abort.signal,
          onOpen: () => {
            if (generation !== streamGeneration) return;
            attempt = 0;
            const wasOffline = connection !== 'online';
            connection = 'online';
            changed();
            if (wasOffline) refreshMeta().catch(() => {});
          },
          onEvent: (e) => onServerEvent(e).catch(() => {}),
        });
      } catch (err) {
        failure = err;
      }
      if (disposed || generation !== streamGeneration) return;
      if (failure instanceof ApiError && failure.isUnauthorized) return handleUnauthorized();
      connection = 'offline';
      changed();
      const delay = retryDelays[Math.min(attempt, retryDelays.length - 1)];
      attempt += 1;
      retryTimer = setTimeout(loop, delay);
      if (retryTimer.unref) retryTimer.unref();
      return undefined;
    };
    loop();
  }

  async function onServerEvent(e) {
    if (auth.status !== 'signed-in' || !client) return;
    if (e.type === 'notification') {
      const id = e.data && typeof e.data.id === 'string' ? e.data.id : null;
      let note = null;
      try {
        const list = await client.notifications({ unread: true, limit: 20 });
        unreadNotifications = list.unread;
        note = list.items.find((n) => n.id === id) || null;
        changed();
      } catch {
        /* the stream loop notices connection problems */
      }
      // Only notifications this user may read are returned by the server; others are ignored.
      if (note) {
        const path = safeNotificationPath(note.link);
        emitEvent('notification', { id: note.id, kind: note.kind, severity: note.severity, title: note.title });
        await actionRunner.run('show_notification', { title: String(note.title || 'Transfinity'), body: String(note.body || '') }, 'system', {
          onClick: () => emitEvent('navigate', { tab: /^approval\./.test(note.kind) ? 'approvals' : 'alerts', path }),
        });
      }
    } else if (e.type === 'approval.updated') {
      try {
        const list = await client.approvals({ status: 'pending', limit: 100 });
        pendingApprovals = list.items.filter((a) => a.status === 'pending').length;
        changed();
      } catch {
        /* ignore */
      }
      emitEvent('approvals-changed', { id: e.data && e.data.id, status: e.data && e.data.status });
    } else if (e.type === 'company.updated') {
      try {
        const me = await client.me();
        if (!me.mfaRequired) {
          auth = { status: 'signed-in', user: me.user, company: me.company };
          changed();
        }
      } catch {
        /* ignore */
      }
    }
  }

  // ------------------------------------------------------------------------------------------
  // assistant
  // ------------------------------------------------------------------------------------------
  /**
   * One entry point for everything the user types or says.
   * @param {{text:string, lang?:'en'|'ta', viaVoice?:boolean, conversationId?:string}} input
   */
  async function submit(input) {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) return { ok: false, code: 'bad_request', message: 'Say or type something first.' };
    if (text.length > 4000) return { ok: false, code: 'bad_request', message: 'That message is too long (4000 characters at most).' };
    const lang = input.lang === 'ta' ? 'ta' : input.lang === 'en' ? 'en' : undefined;
    const source = input.viaVoice ? 'voice' : 'typed';

    const intent = matchPhrase(text);
    if (intent && intent.type === 'action') {
      const result = await actionRunner.run(intent.id, intent.params, source);
      return { ok: true, kind: 'action', action: intent.id, result };
    }
    if (intent && intent.type === 'ui') return { ok: true, kind: 'ui', id: intent.id, read: Boolean(intent.read) };
    if (intent && intent.type === 'review') {
      // Never a decision: the panel opens the approval so the Founder can read it and press Yes/No.
      actionLog.append({ action: 'review_approval', source, ok: true, note: 'words alone never decide' });
      return { ok: true, kind: 'review', decision: intent.decision };
    }

    if (auth.status !== 'signed-in') return { ok: false, code: 'signed_out', status: 401, message: 'Sign in first.' };
    if (input.conversationId !== undefined && input.conversationId !== null && !UUID.test(String(input.conversationId))) return { ok: false, code: 'bad_request', message: 'Invalid conversation.' };
    setActivityInternal('thinking');
    const res = await guarded((c) => c.chat({ message: text, conversationId: input.conversationId || undefined, lang, channel: input.viaVoice ? 'voice' : 'desktop' }));
    if (activity === 'thinking') setActivityInternal('idle');
    if (!res.ok) return res;
    lastAnswer = typeof res.data.answer === 'string' ? res.data.answer : '';
    if (Array.isArray(res.data.proposals) && res.data.proposals.length) refreshMeta().catch(() => {});
    return { ok: true, kind: 'chat', chat: res.data };
  }

  /** The renderer reports listening / speaking so the orb can show it. */
  function setActivity(next) {
    if (!ACTIVITIES.includes(next) || next === 'thinking') return { ok: false, code: 'bad_request', message: 'Unknown activity' };
    if (next === 'listening' && !settings.micEnabled) return { ok: false, code: 'mic_disabled', message: 'The microphone is switched off.' };
    if (activity === 'thinking' && next === 'idle') return { ok: true }; // a request is still running
    setActivityInternal(next);
    return { ok: true };
  }

  async function transcribe({ audio, mimeType, lang }) {
    if (!settings.micEnabled) return { ok: false, code: 'mic_disabled', message: 'The microphone is switched off in Settings.' };
    if (capabilities.serverTranscription !== true) {
      return { ok: false, code: 'stt_not_configured', message: 'Voice input needs a speech-to-text provider configured on the server. Typing works.' };
    }
    if (!Buffer.isBuffer(audio) || audio.length === 0) return { ok: false, code: 'bad_request', message: 'Nothing was recorded.' };
    if (audio.length > 12 * 1024 * 1024) return { ok: false, code: 'too_large', message: 'The recording is too long. Keep it under a minute.' };
    setActivityInternal('thinking');
    const res = await guarded((c) => c.transcribe({ audio, mimeType, language: lang === 'ta' ? 'ta' : 'en' }));
    if (activity === 'thinking') setActivityInternal('idle');
    if (!res.ok) return res;
    return { ok: true, text: typeof res.data.text === 'string' ? res.data.text : '' };
  }

  // ------------------------------------------------------------------------------------------
  // approvals
  // ------------------------------------------------------------------------------------------
  async function listApprovals() {
    const res = await guarded((c) => c.approvals({ status: 'pending', limit: 100 }));
    if (!res.ok) return res;
    const items = res.data.items.filter((a) => a.status === 'pending');
    if (pendingApprovals !== items.length) {
      pendingApprovals = items.length;
      changed();
    }
    return { ok: true, items, counts: res.data.counts };
  }

  async function getApproval({ id }) {
    if (!UUID.test(String(id))) return { ok: false, code: 'bad_request', message: 'Invalid approval id.' };
    const res = await guarded((c) => c.approval(id));
    return res.ok ? { ok: true, ...res.data } : res;
  }

  /**
   * The Founder's Yes/No from the desktop app.
   * Order: role check → load the approval fresh from the server → explicit confirmation of that
   * exact approval (title, scope) → send the decision. Any "no"/close/failure sends nothing.
   */
  async function decide({ id, decision, note }) {
    if (!UUID.test(String(id))) return { ok: false, code: 'bad_request', message: 'Invalid approval id.' };
    if (decision !== 'approve' && decision !== 'reject') return { ok: false, code: 'bad_request', message: 'Decision must be approve or reject.' };
    const cleanNote = typeof note === 'string' ? note.trim().slice(0, 2000) : '';
    if (auth.status !== 'signed-in') return { ok: false, code: 'signed_out', status: 401, message: 'Sign in first.' };
    if (!auth.user || auth.user.role !== 'founder') {
      return { ok: false, code: 'forbidden', status: 403, message: 'Only the Founder can approve or reject. You can read the request, but the decision is theirs.' };
    }
    const fresh = await guarded((c) => c.approval(id));
    if (!fresh.ok) return fresh;
    const approval = fresh.data.approval;
    if (!approval || approval.status !== 'pending') return { ok: false, code: 'conflict', status: 409, message: `This request is no longer waiting for a decision (it is ${approval ? approval.status : 'gone'}).` };

    let confirmed = false;
    try {
      confirmed = (await confirmDecision({ approval, decision, note: cleanNote })) === true;
    } catch {
      confirmed = false;
    }
    if (!confirmed) {
      actionLog.append({ action: 'approval_decision', source: 'ui', ok: false, code: 'not_confirmed', approvalId: id, decision });
      return { ok: false, code: 'not_confirmed', message: 'Nothing was decided.' };
    }
    const res = await guarded((c) => c.decideApproval(id, decision, cleanNote || undefined));
    actionLog.append({ action: 'approval_decision', source: 'ui', ok: res.ok, approvalId: id, decision, payloadHash: approval.payloadHash, ...(res.ok ? { status: res.data.status } : { code: res.code }) });
    refreshMeta().catch(() => {});
    return res.ok ? { ok: true, approval: res.data } : res;
  }

  // ------------------------------------------------------------------------------------------
  // settings
  // ------------------------------------------------------------------------------------------
  async function updateSettings(patch) {
    const prev = settings;
    const result = applySettingsPatch(prev, patch);
    if (!result.ok) return { ok: false, code: 'bad_request', message: result.errors.join(' ') };
    let next = result.settings;
    const changedKeys = result.changed;
    if (!changedKeys.length) return { ok: true, settings: prev, notes: [] };
    const notes = [];

    // A session token belongs to the server that issued it and is never sent anywhere else.
    if (changedKeys.includes('apiUrl') && auth.status !== 'signed-out') {
      await signOut();
      notes.push('You were signed out because the server address changed.');
    }
    if (deps.applySideEffects) {
      const fx = await deps.applySideEffects(changedKeys, next, prev);
      if (fx && Array.isArray(fx.revert)) {
        next = { ...next };
        for (const key of fx.revert) next[key] = prev[key];
      }
      if (fx && fx.error) notes.push(fx.error);
    }
    settings = next;
    const saved = settingsStore.save(settings);
    if (!saved.ok) notes.push('The settings could not be written to disk; they apply until the app closes.');
    if (changedKeys.includes('micEnabled') && !settings.micEnabled && activity === 'listening') activity = 'idle';
    changed();
    return { ok: true, settings, notes };
  }

  function dispose() {
    disposed = true;
    stopStream();
  }

  return {
    init,
    getState,
    signIn,
    verifyMfa,
    signOut,
    submit,
    setActivity,
    transcribe,
    listApprovals,
    getApproval,
    decide,
    updateSettings,
    refreshMeta,
    dispose,
    getLastAnswer: () => lastAnswer,
    getSettings: () => settings,
    getSuggestions: ({ lang } = {}) => guarded((c) => c.suggestions(lang === 'ta' ? 'ta' : 'en')),
    getBriefing: () => guarded((c) => c.briefing()),
    regenerateBriefing: () => guarded((c) => c.generateBriefing()),
    listConversations: () => guarded((c) => c.conversations()),
    loadConversation: ({ id }) => (UUID.test(String(id)) ? guarded((c) => c.messages(id)) : Promise.resolve({ ok: false, code: 'bad_request', message: 'Invalid conversation.' })),
    listNotifications: async () => {
      const res = await guarded((c) => c.notifications({ limit: 50 }));
      if (res.ok && unreadNotifications !== res.data.unread) {
        unreadNotifications = res.data.unread;
        changed();
      }
      return res;
    },
    markNotificationRead: async ({ id }) => {
      if (!UUID.test(String(id))) return { ok: false, code: 'bad_request', message: 'Invalid notification.' };
      const res = await guarded((c) => c.markNotificationRead(id));
      refreshMeta().catch(() => {});
      return res;
    },
    markAllNotificationsRead: async () => {
      const res = await guarded((c) => c.markAllNotificationsRead());
      refreshMeta().catch(() => {});
      return res;
    },
    runAction: ({ id, params, source }) => actionRunner.run(id, params || {}, source === 'tray' || source === 'hotkey' ? source : 'ui'),
    getActionLog: () => ({ ok: true, items: actionLog.recent(50) }),
  };
}

module.exports = { createController };
