'use strict';
/**
 * Client for the Transfinity backend, used ONLY by the Electron main process (renderers never
 * talk to the network). Device sessions authenticate with `Authorization: Bearer <token>`;
 * no cookies are used, so the server's CSRF rules for cookie sessions do not apply.
 *
 * Pure Node/Fetch code with an injectable fetch, so it is tested against a real API with
 * `node --test` (see test/integration).
 */
const { randomBytes } = require('node:crypto');
const { createSseParser } = require('./sse');
const { parseServerUrl } = require('./urls');

const API_PREFIX = '/api/v1';

class ApiError extends Error {
  /**
   * @param {number} status HTTP status (0 = the server could not be reached)
   * @param {string} code machine code from the server (`unauthorized`, `forbidden`, …) or `network` / `timeout`
   */
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
  get isNetwork() {
    return this.status === 0;
  }
  get isUnauthorized() {
    return this.status === 401;
  }
}

function encodeMultipart(fields, file) {
  const boundary = `----tfdesktop${randomBytes(12).toString('hex')}`;
  const parts = [];
  const safe = (s) => String(s).replace(/["\r\n]/g, '_');
  for (const [name, value] of Object.entries(fields || {})) {
    if (value === undefined || value === null) continue;
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${safe(name)}"\r\n\r\n${String(value)}\r\n`, 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safe(file.filename)}"\r\nContent-Type: ${safe(file.contentType)}\r\n\r\n`, 'utf8'));
  parts.push(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

class ApiClient {
  /**
   * @param {{baseUrl:string, fetchImpl?:typeof fetch, deviceName?:string, userAgent?:string, timeoutMs?:number}} opts
   */
  constructor(opts) {
    const parsed = parseServerUrl(opts.baseUrl);
    if (!parsed.ok) throw new ApiError(0, 'bad_server_url', parsed.error);
    this.origin = parsed.origin;
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.deviceName = (opts.deviceName || 'Windows desktop').slice(0, 80);
    this.userAgent = opts.userAgent || 'TransfinityDesktop';
    this.timeoutMs = opts.timeoutMs || 30_000;
    this._token = null;
  }

  setToken(token) {
    this._token = typeof token === 'string' && token ? token : null;
  }
  get hasToken() {
    return Boolean(this._token);
  }
  /** Only for handing the token to the encrypted store. */
  exportToken() {
    return this._token;
  }

  _url(path, query) {
    const url = new URL(`${API_PREFIX}${path}`, this.origin);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    return url.toString();
  }

  _headers(extra) {
    const headers = { Accept: 'application/json', 'User-Agent': this.userAgent, ...extra };
    if (this._token) headers.Authorization = `Bearer ${this._token}`;
    return headers;
  }

  async request(method, path, { body, query, timeoutMs, multipart, auth = true, url: rawUrl } = {}) {
    const headers = this._headers();
    if (!auth) delete headers.Authorization;
    let payload;
    if (multipart) {
      headers['Content-Type'] = multipart.contentType;
      payload = multipart.body;
    } else if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body ?? {});
    }
    let res;
    try {
      res = await this.fetchImpl(rawUrl || this._url(path, query), {
        method,
        headers,
        body: payload,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs || this.timeoutMs),
      });
    } catch (err) {
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw new ApiError(0, 'timeout', 'The server did not answer in time.');
      throw new ApiError(0, 'network', `Cannot reach the server at ${this.origin}. Check that it is running and that the address in Settings is right.`);
    }
    const text = await res.text().catch(() => '');
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const code = (data && typeof data.error === 'string' && data.error) || `http_${res.status}`;
      const message = (data && typeof data.message === 'string' && data.message) || `The server answered with HTTP ${res.status}.`;
      throw new ApiError(res.status, code, message, data && data.details);
    }
    if (data === null && text) throw new ApiError(res.status, 'bad_response', 'The server sent an answer this app does not understand. Is the server address right?');
    return data;
  }

  // ---------------- health ----------------
  health() {
    return this.request('GET', '', { url: new URL('/health', this.origin).toString(), auth: false, timeoutMs: 8000 });
  }

  // ---------------- authentication ----------------
  /**
   * Device sign-in. The password is used for this one request and never stored.
   * @returns {Promise<{token:string, mfaRequired:boolean, user:object, company:object|null}>}
   */
  async login(email, password) {
    const res = await this.request('POST', '/auth/login', { auth: false, body: { email, password, device: { name: this.deviceName } } });
    if (!res || typeof res.token !== 'string' || !res.token) throw new ApiError(200, 'bad_response', 'The server did not return a device session. Is the server up to date?');
    this.setToken(res.token);
    return res;
  }
  verifyMfa(code) {
    return this.request('POST', '/auth/mfa/verify', { body: { code } });
  }
  me() {
    return this.request('GET', '/auth/me');
  }
  /** Revokes this device session on the server and forgets the token locally. */
  async logout() {
    try {
      if (this._token) await this.request('POST', '/auth/logout', { timeoutMs: 8000 });
    } finally {
      this.setToken(null);
    }
  }

  // ---------------- AI CEO ----------------
  chat({ message, conversationId, lang, channel }) {
    const body = { message, channel: channel || 'desktop' };
    if (conversationId) body.conversationId = conversationId;
    if (lang) body.lang = lang;
    return this.request('POST', '/ceo/chat', { body, timeoutMs: 120_000 });
  }
  suggestions(lang) {
    return this.request('GET', '/ceo/suggestions', { query: { lang } });
  }
  engine() {
    return this.request('GET', '/ceo/engine');
  }
  conversations() {
    return this.request('GET', '/ceo/conversations');
  }
  messages(conversationId) {
    return this.request('GET', `/ceo/conversations/${encodeURIComponent(conversationId)}/messages`);
  }
  briefing() {
    return this.request('GET', '/ceo/briefing', { timeoutMs: 60_000 });
  }
  generateBriefing() {
    return this.request('POST', '/ceo/briefing/generate', { timeoutMs: 60_000 });
  }
  overview() {
    return this.request('GET', '/ceo/overview', { timeoutMs: 60_000 });
  }

  // ---------------- approvals ----------------
  approvals({ status, limit } = {}) {
    return this.request('GET', '/approvals', { query: { status, limit } });
  }
  approval(id) {
    return this.request('GET', `/approvals/${encodeURIComponent(id)}`);
  }
  /** The Founder's explicit Yes/No. Call ONLY after the user confirmed this exact approval. */
  decideApproval(id, decision, note) {
    if (decision !== 'approve' && decision !== 'reject') throw new ApiError(0, 'bad_request', 'Decision must be approve or reject');
    const body = { decision };
    if (note) body.note = note;
    return this.request('POST', `/approvals/${encodeURIComponent(id)}/decision`, { body, timeoutMs: 120_000 });
  }

  // ---------------- notifications ----------------
  notifications({ unread, limit } = {}) {
    return this.request('GET', '/notifications', { query: { unread: unread === undefined ? undefined : String(Boolean(unread)), limit } });
  }
  markNotificationRead(id) {
    return this.request('POST', `/notifications/${encodeURIComponent(id)}/read`);
  }
  markAllNotificationsRead() {
    return this.request('POST', '/notifications/read-all');
  }

  // ---------------- voice ----------------
  voiceCapabilities() {
    return this.request('GET', '/voice/capabilities');
  }
  /** @param {{audio:Buffer, mimeType:string, language?:'en'|'ta'}} input */
  transcribe({ audio, mimeType, language }) {
    const type = /^audio\/[a-z0-9.+-]+(;\s*codecs=[a-z0-9.,"\s-]+)?$/i.test(mimeType || '') ? mimeType : 'audio/webm';
    const ext = type.includes('wav') ? 'wav' : type.includes('mp4') ? 'mp4' : type.includes('ogg') ? 'ogg' : 'webm';
    const multipart = encodeMultipart({ language }, { filename: `speech.${ext}`, contentType: type.split(';')[0], data: audio });
    return this.request('POST', '/voice/transcribe', { multipart, timeoutMs: 90_000 });
  }

  // ---------------- realtime (Server-Sent Events) ----------------
  /**
   * Open the realtime stream. Resolves when the stream ends normally (server closed / aborted),
   * rejects with ApiError when it cannot be opened.
   * @param {{signal?:AbortSignal, onOpen?:()=>void, onEvent:(e:{type:string, data:any})=>void, onHeartbeat?:()=>void}} handlers
   */
  async openEvents({ signal, onOpen, onEvent, onHeartbeat }) {
    let res;
    try {
      res = await this.fetchImpl(this._url('/events'), {
        method: 'GET',
        headers: this._headers({ Accept: 'text/event-stream' }),
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal,
      });
    } catch (err) {
      if (signal && signal.aborted) return;
      throw new ApiError(0, 'network', `Cannot reach the server at ${this.origin}.`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      throw new ApiError(res.status, (data && data.error) || `http_${res.status}`, (data && data.message) || `The realtime channel answered HTTP ${res.status}.`);
    }
    if (!res.body) throw new ApiError(res.status, 'bad_response', 'The realtime channel has no body.');
    const parser = createSseParser(
      (e) => {
        if (e.event === 'ready') {
          if (onOpen) onOpen();
          return;
        }
        let data = {};
        try {
          data = e.data ? JSON.parse(e.data) : {};
        } catch {
          data = {};
        }
        onEvent({ type: e.event, data });
      },
      () => onHeartbeat && onHeartbeat(),
    );
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
    } catch (err) {
      if (signal && signal.aborted) return;
      throw new ApiError(0, 'network', 'The realtime connection was interrupted.');
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* already released */
      }
    }
  }
}

module.exports = { ApiClient, ApiError, API_PREFIX, encodeMultipart };
