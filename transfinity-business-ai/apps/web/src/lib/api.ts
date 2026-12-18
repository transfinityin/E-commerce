/**
 * Typed client for the Transfinity API.
 *
 * - Same-origin only: every call goes to `/api/v1/...` on this Next.js origin, which forwards
 *   it to the API service. The session is an httpOnly cookie the browser attaches by itself.
 * - Cookie-authenticated writes must carry `x-tf-csrf: 1` (the API rejects them otherwise).
 * - Errors are `{ error, message, details? }`; they surface as `ApiError` with the server's
 *   own human-readable `message`.
 * - 401 → /login (keeping the page the user wanted); `mfa_required` → /login/verify.
 */
export const API_BASE = '/api/v1';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
  get isForbidden() {
    return this.status === 403;
  }
  get isNotFound() {
    return this.status === 404;
  }
  get isEmergencyStop() {
    return this.status === 423 || this.code === 'emergency_stop';
  }
}

export type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  signal?: AbortSignal;
  /** Do not navigate to /login when the API answers 401 (used by the sign-in pages themselves). */
  noAuthRedirect?: boolean;
}

export function apiUrl(path: string, query?: Record<string, QueryValue>): string {
  const clean = path.startsWith('/api/') ? path : `${API_BASE}${path.startsWith('/') ? '' : '/'}${path}`;
  if (!query) return clean;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `${clean}${clean.includes('?') ? '&' : '?'}${s}` : clean;
}

const PUBLIC_PREFIXES = ['/login', '/register', '/careers'];

function redirectToSignIn(code: string): void {
  if (typeof window === 'undefined') return;
  const here = window.location.pathname + window.location.search;
  if (window.location.pathname === '/' || PUBLIC_PREFIXES.some((p) => window.location.pathname.startsWith(p))) return;
  const next = encodeURIComponent(here);
  window.location.assign(code === 'mfa_required' ? `/login/verify?next=${next}` : `/login?next=${next}`);
}

function friendlyNetworkMessage(): string {
  return 'Cannot reach the server. Check your connection and that the API service is running, then try again.';
}

async function parseBody(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('application/json')) {
    try {
      return await res.json();
    } catch {
      return undefined;
    }
  }
  const text = await res.text();
  return text === '' ? undefined : text;
}

export async function request<T = unknown>(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (method !== 'GET' && method !== 'HEAD') headers['x-tf-csrf'] = '1';
  let payload: BodyInit | undefined;
  if (body instanceof FormData) {
    payload = body; // the browser sets the multipart boundary
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  let res: Response;
  try {
    res = await fetch(apiUrl(path, opts.query), { method, headers, body: payload, credentials: 'include', signal: opts.signal, cache: 'no-store' });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    throw new ApiError(0, 'network', friendlyNetworkMessage());
  }

  const data = await parseBody(res);
  if (res.ok) return data as T;

  const obj = (data && typeof data === 'object' ? data : {}) as { error?: string; message?: string; details?: unknown };
  const code = obj.error ?? (res.status === 401 ? 'unauthorized' : `http_${res.status}`);
  let message = obj.message;
  if (!message) {
    if (res.status === 502 || res.status === 503 || res.status === 504 || res.status === 500) message = 'The server is not responding right now. Please try again in a moment.';
    else if (res.status === 404) message = 'That was not found.';
    else message = `The request failed (${res.status}).`;
  }
  if (res.status === 401 && !opts.noAuthRedirect) redirectToSignIn(code);
  throw new ApiError(res.status, code, message, obj.details);
}

export const api = {
  get: <T = unknown>(path: string, opts?: RequestOptions) => request<T>('GET', path, undefined, opts),
  post: <T = unknown>(path: string, body?: unknown, opts?: RequestOptions) => request<T>('POST', path, body, opts),
  patch: <T = unknown>(path: string, body?: unknown, opts?: RequestOptions) => request<T>('PATCH', path, body, opts),
  put: <T = unknown>(path: string, body?: unknown, opts?: RequestOptions) => request<T>('PUT', path, body, opts),
  del: <T = unknown>(path: string, body?: unknown, opts?: RequestOptions) => request<T>('DELETE', path, body, opts),
  /** multipart/form-data: text fields first, then the file under `file` (what the API upload parser expects). */
  upload: <T = unknown>(path: string, fields: Record<string, string | undefined | null>, file?: File | Blob | null, filename?: string, opts?: RequestOptions) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== '') form.append(k, v);
    if (file) form.append('file', file, filename ?? (file instanceof File ? file.name : 'upload.bin'));
    return request<T>('POST', path, form, opts);
  },
};

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return 'Something went wrong. Please try again.';
}

/** Only allow same-site relative return paths (never an absolute URL from a query string). */
export function safeNext(next: string | null | undefined, fallback = '/app'): string {
  if (!next) return fallback;
  if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return fallback;
  return next;
}
