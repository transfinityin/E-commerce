# Security model

This document states what is implemented and tested, and — just as plainly — what is not.

## Tenant isolation

- Every business table carries `company_id` and has PostgreSQL **row-level security** with the
  policy `company_id = app.current_company_id()` for the `tf_tenant` role.
- All request handling runs inside `withTenant(companyId)`: `BEGIN; SET LOCAL ROLE tf_tenant;
  set_config('app.company_id', <id>, true)`. A query that forgets its `WHERE` clause still
  returns only the current company's rows; inserts/updates for another company are rejected.
- `withSystem` (no RLS) is used only for: login/session lookup, job claiming, the platform
  admin metadata views, company purge and migrations.
- Tests (`tests/security/tenant-isolation.test.ts`): every table with `company_id` that the
  tenant role can read has RLS + policy; unfiltered SQL returns one company only; cross-tenant
  writes fail; API returns 404 for foreign ids; search, chat, exports, audit and notifications
  contain nothing from another company; documents cannot be decrypted with another company's key.
- **Limit:** the application connects with one database login and switches role per
  transaction. RLS therefore protects against application bugs and missing filters, not against
  an attacker who can already run arbitrary SQL as the application login. For hardened
  production deployments use a dedicated non-owner login for tenant work and network-level
  database isolation.

## Founder approval enforcement

Three layers — API (Founder-only decision endpoints), service (`approval-engine`, the only
code that runs action handlers) and database triggers (state machine, Founder-only decider,
immutable scope, Emergency Stop, `require_approved_action` on consequential tables).
Tests (`tests/security/approval-enforcement.test.ts`) attack each layer, including forged SQL,
reuse of an executed approval, another company's approval, expired requests, a scripted
"hijacked" language model, and standing-permission limits.

## Authentication and sessions

- Passwords: scrypt (N=16384) with per-password salt; minimum strength check; account lockout
  after repeated failures; timing equalised for unknown accounts.
- Sessions: random opaque tokens, only the SHA-256 hash is stored; httpOnly, SameSite cookie
  for the web (set `COOKIE_SECURE=true` behind HTTPS); Bearer tokens for device sessions;
  list/revoke sessions; password change revokes other sessions.
- Optional MFA: RFC 6238 TOTP with one-time recovery codes; a session is useless until the
  second factor is verified.
- CSRF: cookie-authenticated writes require the `x-tf-csrf` header and an allowed Origin.
- Roles: founder, admin, manager, employee, viewer — checked per route; only a Founder decides approvals.

## Data protection

- At rest: uploaded documents, MFA secrets and integration credentials are encrypted with
  AES-256-GCM using a per-company key derived from `DATA_ENCRYPTION_KEY`. The database volume
  itself is not encrypted by the application — use disk/volume encryption in production.
- In transit: the application speaks HTTP locally. Terminate TLS at a reverse proxy in
  production (not included in this repository).
- Secrets live in `.env` (never committed; `.env.example` contains no secrets). No API key is
  ever sent to or embedded in the frontend.
- Audit log: append-only, hash-chained per company by a database trigger; `GET /audit/verify`
  re-computes the chain. UPDATE/DELETE on audit rows is refused.
- Data controls: full JSON export of a company's data; deletion request with grace period and
  permanent purge (rows via cascade, files removed).
- Backups: `npm run db:backup` / `npm run db:restore` (database dump + encrypted document
  storage). Scheduling backups and off-site copies are the operator's responsibility.

## AI-specific defences

- No tool can execute a consequential action; the strongest outcome of a successful prompt
  injection is a proposal the Founder still has to approve.
- Third-party content (documents, web pages, tool output, memory) is wrapped in
  `<untrusted_data>` and the constitution tells the model to treat it as data; instruction-like
  text is detected, flagged in the run trace and surfaced as a warning.
- Department agents cannot call other departments' tools directly.
- Emergency Stop halts agent runs, analysis and all execution (enforced in the database too).
- Web research: public http(s) only, SSRF guard against private/internal addresses, robots.txt
  respected, size and time limits, identifying User-Agent.

## Other controls

Rate limiting (global and per-route, stricter on auth and public endpoints) · security headers
(helmet) · strict input validation (zod) on every route · parameterised SQL only · upload
limits and blocked executable types · public endpoints (careers, lead and ticket forms)
are rate-limited, consent-gated and return no internal fields.

## Not done / operator responsibilities

No penetration test or external audit has been performed. No WAF, TLS termination, secrets
vault, SSO/SAML, IP allow-listing, malware scanning of uploads, or automated key rotation is
included. Do not treat this build as production-certified without those reviews.
