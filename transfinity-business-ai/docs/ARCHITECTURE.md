# Architecture

Transfinity Business AI is a TypeScript monorepo (npm workspaces). Source is consumed
directly (`tsx` on the server, Next.js for the web app) — there is no separate build step for
the backend packages.

```
                         ┌──────────────────────────── Browser ────────────────────────────┐
                         │  apps/web  (Next.js App Router, React, Tailwind)                 │
                         │  same-origin /api/* → rewrite → API   ·  SSE /api/v1/events      │
                         └───────────────┬─────────────────────────────────────────────────┘
   apps/desktop (Electron) ── Bearer ────┤  httpOnly cookie session + CSRF header
                                         ▼
┌──────────────────────────────── services/api (Fastify) ───────────────────────────────────┐
│ auth · company · approvals · memory/documents · notifications · integrations · voice ·    │
│ admin · events(SSE)            + one route module per department under /api/v1/<id>       │
│                                                                                            │
│  packages/department-kit   route kit (authn, roles, zod validation, tenant transaction)   │
│  departments/*             16 department modules (tools, intents, actions, analyzers,     │
│                            request handlers, snapshot, dashboard, declarative UI, routes) │
│  packages/ai-core          agent runtime · rules engine · LLM providers · orchestration   │
│                            bus · analyzers · prompt-injection defences                    │
│  packages/approval-engine  propose → Founder decision → single-use execution → verify     │
│  packages/company-memory   profile, rules, decisions, documents (encrypted), search       │
│  packages/integrations     channel adapters (SMTP, WhatsApp Cloud, simulated outbox),     │
│                            public web fetch (SSRF guard, robots.txt), STT adapter         │
│  packages/auth             scrypt passwords, sessions, TOTP MFA, AES-256-GCM              │
│  packages/database         pool, tenant/system transactions, migrations, audit, jobs,     │
│                            realtime (LISTEN/NOTIFY)                                       │
│  packages/platform         department registry, job wiring, data export / purge, env      │
└───────────────┬───────────────────────────────────────────────────────────┬──────────────┘
                │ SQL (tenant role + RLS)                                    │ jobs table
                ▼                                                            ▼
        PostgreSQL 16  ◄──────────────────────────────────────  services/workers (or the
        (row-level security, approval and audit triggers)        API's embedded worker)
```

## Request path

1. `services/api/src/server.ts` resolves the session (cookie `tf_session` for the web, Bearer
   token for device sessions), enforces the CSRF header on cookie-authenticated writes and
   rate limits.
2. `createRouteKit().route()` checks the role, validates body/query/params with zod, opens a
   **tenant transaction** (`withTenant`: `SET LOCAL ROLE tf_tenant` + `app.company_id`), checks
   the department is enabled, and calls the handler with `{ db, user, actor, company, ... }`.
3. Handlers call department services. Consequential operations go to
   `requestAction` (approval engine) — never straight to the database.
4. The transaction commits; realtime events (`pg_notify`) reach browsers over SSE.

## The Founder approval engine (`packages/approval-engine`)

- `ActionHandler` registry: every consequential operation in the product is a registered
  action type with a zod payload schema, `execute`, and `verify`.
- `proposeAction` (agents, analyzers, non-Founder users) → `approvals` row, status `pending`.
  `requestAction` for a Founder records a `founder_direct` approval (their instruction *is* the
  authorisation) and executes; for everyone else it proposes.
- `decideApproval` — Founder only. `executeApproval` — atomically claims the row
  (`approved → executing`), re-checks the payload hash, runs the handler in a savepoint,
  verifies, records the result, notifies. Single use.
- Database triggers enforce the same rules below the application: legal state transitions,
  Founder-only decider of the same company, immutable scope, no execution during Emergency
  Stop, and `app.require_approved_action()` on tables whose rows *are* consequential actions
  (e.g. `outbound_messages`, payments, purchase orders).
- Standing permissions: Founder-created, limited by action type, payload constraints, maximum
  amount, uses per day and validity; anything outside falls back to a normal request.

## The agent engine (`packages/ai-core`)

- **Tools** have three tiers — `read`, `draft`, `propose`. There is no tier that executes a
  consequential action, so a compromised model can at most create a proposal.
- **Engines**: the default is a deterministic **rules engine** (`AI_PROVIDER=rules`):
  bilingual keyword intents answer a fixed set of business questions from recorded data, and
  the UI labels it as such. With `AI_PROVIDER=ollama | anthropic | openai-compatible` the same
  tools are driven by a language model through a provider-independent loop
  (plan → tool calls → evidence → answer) with retries and fallback to the rules engine.
- Every run is stored (`agent_runs`, `agent_steps`): plan, tool calls, results, proposals,
  errors, injection flags — the run trace is visible in the UI.
- **Orchestration bus**: departments never import each other. `requestDepartment` records the
  hand-off in `department_requests`, calls the target department's registered handler and
  audits it. **Analyzers** run daily and on demand and write `insights` (optionally with a
  proposal that waits for the Founder).
- Prompts are Markdown files in `/prompts` (constitution, policies, department roles).

## Departments

See `docs/DEPARTMENT_GUIDE.md` for the contract. Adding a department = a new workspace
package exporting a `DepartmentModule`, a loader line in `packages/platform/src/departments.ts`,
an id in `packages/shared/src/departments.ts`, and a prompt file. The web app renders any
department from its `DashboardSpec` and declarative `DepartmentUi` — no frontend change needed.

## Background work and realtime

- Persistent job queue in PostgreSQL (`jobs`, `FOR UPDATE SKIP LOCKED`, backoff, dead-letter
  notification to the Founder). Run embedded in the API (`EMBEDDED_WORKER=true`, default) or
  as `services/workers`.
- `system.tick` schedules the daily cycle per company (expire stale approvals → analyzers →
  briefing), purges companies past their deletion grace period and cleans old sessions/jobs.
- Realtime: `pg_notify('tf_events')` → API listener → Server-Sent Events per company.

## Extension points

New departments (contract above) · new LLM providers (`LlmProvider` in `providers.ts`) ·
new channels (`packages/integrations/src/channels.ts`) · new integrations (catalogue with an
honest `implementation` status) · new action types (any department) · mobile clients (the API
is client-agnostic; device sessions use Bearer tokens).
