# Department developer guide

How to build or extend a department in Transfinity Business AI. Every department is a workspace
package in `departments/<id>` that exports **one** `DepartmentModule` as its default export.
The reference implementation to read first is `departments/ceo` (tools, intents, actions,
analyzers, routes) together with `packages/department-kit/src/index.ts` (the contract).

## 1. Non-negotiable rules

1. **Founder approval.** Anything consequential — sending a message to anyone outside the
   company, hiring/rejecting, offers, assigning or changing a person's tasks, spending,
   payments, refunds, purchases, publishing content, changing prices/policies/accounts —
   is an `ActionHandler`. It is only ever run by the approval engine. Routes call
   `requestAction(db, actor, {...})`: for the Founder this records an explicit, audited
   `founder_direct` approval and executes; for anyone else (and for every AI agent) it creates
   a *pending* approval and nothing happens. Agents use `ctx.propose(...)` in a `propose` tool.
   There is no other path. Silence is never approval. Never write a "shortcut" that performs
   the action directly, not even for admins.
   Internal bookkeeping of facts a user typed in (recording a sale that already happened,
   logging an expense, adding a lead, writing a draft, saving a note, changing the status of
   an internal record) is *not* consequential and is done directly by the route.
2. **Tenant isolation.** Every table has `company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE`
   and `SELECT app.enable_tenant_rls('<table>');`. All queries run through the `TenantDb`
   handed to you (`db`), never through `withSystem`. A security test fails the build if a
   table with `company_id` lacks RLS.
3. **Evidence, never invention.** Every number an agent states comes from a query on this
   company's records and carries an `EvidenceRef`. When data is missing say so in `dataGaps`
   with how to supply it ("Record today's sales in Sales → Daily sales"). Estimates and
   forecasts are labelled `verified: false`. Never fabricate metrics, sources, competitors,
   reviews or URLs. Never claim a physical visit or a live integration that was not called.
4. **Departments never import each other.** Cross-department work goes through the AI CEO
   orchestration layer: `requestDepartment(db, { from, to, type, payload })` /
   `ctx.ask(to, type, payload)` in analyzers. Handle `status !== 'completed'` gracefully
   (the other department may be disabled) — treat it as a data gap, not an error.
5. **Honest status.** `features[]` says `working` only for what your tests exercise,
   `partial` with a note for what has stated limits, `planned` for what is not built.
   No button or endpoint may pretend to do something it does not.
6. **Traceability.** Call `audit(db, actor, { action: '<dept>.<thing>.<verb>', entityType, entityId, summary })`
   for every create/update/delete a human or agent performs.

## 2. Package layout

```
departments/<id>/
  package.json            name @transfinity/dept-<id> (already created — do not add dependencies)
  tsconfig.json
  migrations/01NN_<id>_<name>.sql     numeric prefix unique across the repo (see table below)
  src/index.ts            default export: the DepartmentModule
  src/service.ts          business logic (pure functions taking `db: TenantDb`)
  src/agent.ts            tools, intents, actions, analyzers, request handlers, snapshot
  src/routes.ts           REST endpoints
  src/ui.ts               declarative UI (DepartmentUi)
  tests/<id>.test.ts      integration tests against real PostgreSQL through the HTTP API
prompts/departments/<id>.md           the agent's role instructions (Markdown)
```

Migration prefixes: hr 0110-0119, finance 0120-0129, sales 0130-0139, crm 0140-0149,
marketing 0150-0159, seo 0160-0169, ecommerce 0170-0179, operations 0180-0189,
research 0190-0199, strategy 0200-0209, legal 0210-0219, tax 0220-0229, support 0230-0239,
it 0240-0249, risk 0250-0259. File name example: `0120_finance_core.sql`.
Table names are prefixed with the department (`fin_transactions`, `hr_candidates`, ...) so
they can never collide.

### Migration template

```sql
CREATE TABLE ops_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sku text NOT NULL,
  name text NOT NULL,
  on_hand numeric(14,3) NOT NULL DEFAULT 0,
  meta jsonb NOT NULL DEFAULT '{}',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, sku)
);
CREATE INDEX ops_items_company ON ops_items (company_id);
CREATE TRIGGER ops_items_touch BEFORE UPDATE ON ops_items FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('ops_items');                       -- SELECT, INSERT, UPDATE, DELETE
-- SELECT app.enable_tenant_rls('x_ledger', 'SELECT, INSERT');   -- append-only tables

-- A table whose rows ARE a consequential action (a payment, an offer, a published post)
-- must have `approval_id uuid NOT NULL REFERENCES approvals(id)` and this trigger. The insert
-- then fails unless that approval is currently being executed by the approval engine:
CREATE TRIGGER fin_payments_requires_approval BEFORE INSERT ON fin_payments
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
```

Migrations are plain SQL, run once in a transaction, in filename order. Never edit a core
migration; never reference another department's tables. Core tables you may read/reference:
`companies`, `users` (id, name, email, role, status), `approvals`, `documents`,
`outbound_messages`, `memory_items`, `notifications`, `insights`.
pg type notes: `numeric` comes back as a JS number, `date` as `'YYYY-MM-DD'` string,
`timestamptz` as Date, `jsonb` parsed. When writing a jsonb column that holds an array of
primitives pass `json(value)` (from `@transfinity/database`) or `JSON.stringify`.

## 3. The module

```ts
import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';
export const operationsDepartment: DepartmentModule = {
  id: 'operations', name: 'Operations & Inventory', description: '...',
  features: [{ name: 'Stock ledger', status: 'working' }, { name: 'Barcode scanning', status: 'planned' }],
  tools, intents, actions, analyzers, requests, snapshot, jobs, ui, routes,
  async dashboard(db, company) { const d = emptyDashboard('operations'); /* kpis, charts, tables, notices */ return d; },
};
export default operationsDepartment;
```

### 3.1 Tools (`AgentTool`) — what the AI can do

`kind` is `read` (query records), `draft` (internal non-consequential write, e.g. save a
draft) or `propose` (create a Founder approval through `ctx.propose`). There is no tier that
executes a consequential action. Name: `<dept>.<snake_name>`. Input is a zod object schema
(keep it flat and simple; it is converted to JSON Schema for LLM providers).

```ts
{
  name: 'operations.get_low_stock', department: 'operations', kind: 'read',
  description: 'Items at or below their reorder level.',
  input: z.object({ limit: z.number().int().min(1).max(100).optional() }),
  async run(ctx, input) {
    const rows = await ctx.db.query('SELECT sku, name, on_hand, reorder_level FROM ops_items WHERE on_hand <= reorder_level ORDER BY on_hand LIMIT $1', [input.limit ?? 20]);
    return {
      data: rows,
      summary: `${rows.length} item(s) low on stock`,
      evidence: [{ kind: 'record', label: 'Stock ledger', ref: 'ops_items:on_hand<=reorder_level', verified: true }],
      dataGaps: (await ctx.db.one('SELECT count(*)::int AS n FROM ops_items')).n === 0 ? ['No inventory items are recorded. Add them in Operations → Inventory.'] : [],
    };
  },
}
```

### 3.2 Rule intents — answers without an LLM

The default engine is a deterministic rules engine (`AI_PROVIDER=rules`). A `RuleIntent`
matches when **every** keyword group in `match` has at least one hit in the lower-cased
question (English and Tamil keywords), and `handle` builds the answer by calling tools via
`ctx.callTool(name, input)` (which records the step and collects evidence/data gaps).
Answer in `ctx.lang` (`'en' | 'ta'`); always say plainly when nothing is recorded.
Give 2+ `examples` (one Tamil). Keep keyword groups specific enough not to steal other
departments' questions (the best-scoring intent wins; `boost` words break ties).

### 3.3 Actions (`ActionHandler`) — executed only after approval

```ts
const payload = z.object({ supplierId: z.uuid(), items: z.array(z.object({ sku: z.string(), qty: z.number().positive(), unitCost: z.number().nonnegative() })).min(1), total: z.number().positive() });
{
  type: 'operations.place_purchase_order', department: 'operations',
  title: 'Place a purchase order', description: 'Order stock from a supplier.',
  riskLevel: 'medium', payload,
  amountOf: (p) => p.total,                     // enables "max amount" standing permissions
  async execute({ db, approval, payload }) {    // runs inside the tenant transaction while status = executing
    const po = await db.insert('ops_purchase_orders', { approval_id: approval.id, supplier_id: payload.supplierId, total: payload.total, status: 'ordered' });
    return { purchaseOrderId: po.id };
  },
  async verify({ db, result }) {                // independent check that it really happened
    const row = await db.maybeOne('SELECT 1 FROM ops_purchase_orders WHERE id = $1', [result.purchaseOrderId]);
    return { verified: Boolean(row), details: row ? 'Purchase order recorded.' : 'Purchase order not found.' };
  },
} satisfies ActionHandler<z.infer<typeof payload>>
```

External messages inside `execute`: `queueOutboundMessage(db, approval, { channel: 'email'|'whatsapp', to, toName, subject, body, relatedType, relatedId })`
and `verify: ({ db, approval }) => verifyOutboundMessages(db, approval.id, <count>)` (both from
`@transfinity/approval-engine`). Delivery is done by the worker through the configured channel
adapter (simulated local outbox when no SMTP/WhatsApp credentials are set — never claim it was
really delivered).

From a route: `return requestAction(db, actor, { actionType, title, summary, payload, evidence, costEstimate, benefits, risks, relatedType, relatedId })`
→ `{ approval, executed }`. From a `propose` tool: `const approval = await ctx.propose({...}); return { data: { approvalId: approval.id, status: approval.status }, summary: 'Approval requested from the Founder', proposals: [approval] };`
A good proposal has a specific title, a summary a Founder can decide on, evidence, cost,
benefits and risks. If your records should change when a request is rejected, keep a
`pending_approval` status on your row and reconcile it lazily when listing (join `approvals`
on `related_id`), or register a hook with `onApprovalEvent` in your index.ts.

### 3.4 Orchestration requests

`requests: { budget_check: async ({ db, company, from, payload }) => ({ response: {...}, evidence: [...] }) }`
Validate `payload` with zod inside the handler. Agreed request catalogue (implement the ones
your department owns exactly as specified; call the others defensively):

| To | Type | Payload | Response |
|---|---|---|---|
| finance | `budget_check` | `{ amount, purpose, category? }` | `{ known: boolean, affordable: boolean\|null, cashBalance: number\|null, budgetRemaining: number\|null, basis: string }` |
| finance | `record_income` | `{ amount, date?, category, description, sourceType, sourceId, taxAmount?, counterparty?, paymentMethod? }` | `{ transactionId, duplicate }` (idempotent on sourceType+sourceId) |
| finance | `record_expense` | same as record_income | `{ transactionId, duplicate }` |
| finance | `financial_summary` | `{ from?, to? }` (ISO dates, default this month) | `{ from, to, revenue, expenses, profit, cashBalance, byCategory: [{ category, type, total }] }` |
| finance | `tax_ledger` | `{ from, to }` | `{ sales: [{ date, amount, taxAmount, description, counterparty }], purchases: [...] }` |
| sales | `record_sale` | `{ amount, date?, channel, customerName?, items?: [{ name, qty, unitPrice }], taxAmount?, sourceType, sourceId }` | `{ saleId, duplicate }` (posts income to finance) |
| sales | `sales_summary` | `{ from?, to? }` | `{ from, to, total, count, byDay: [{ date, total, count }], byChannel: [{ channel, total }] }` |
| crm | `upsert_customer` | `{ name, email?, phone?, source? }` | `{ customerId, created }` |
| crm | `create_lead` | `{ name, email?, phone?, source, interest?, notes? }` | `{ leadId, duplicate }` |
| crm | `customer_lookup` | `{ email?, phone?, name? }` | `{ customer: { id, name, email, phone } \| null }` |
| operations | `stock_level` | `{ sku }` | `{ known, sku, name?, onHand?, reorderLevel? }` |
| operations | `adjust_stock` | `{ sku, qtyDelta, reason, sourceType, sourceId }` | `{ known, onHand? }` (idempotent) |
| hr | `headcount` | `{}` | `{ employees, byDepartment: [{ department, count }], openVacancies }` |
| marketing | `campaign_summary` | `{ from?, to? }` | `{ campaigns: [{ id, name, channel, spend, leads, revenue, roi }] }` |
| research | `fetch_source` | `{ url, purpose }` | `{ sourceId, url, title, excerpt, fetchedAt }` |
| strategy | `active_goals` | `{}` | `{ goals: [{ id, title, metric, target, current, dueDate }] }` |
| risk | `register_risk` | `{ title, description, category, likelihood: 1-5, impact: 1-5 }` | `{ riskId, duplicate }` |

To put a task in front of an employee from any department, propose the HR action
`hr.assign_task` with payload `{ title, description?, assigneeEmployeeId?, department, dueDate?, priority?: 'low'|'medium'|'high'|'urgent', sourceType?, sourceId? }`
(wrap in try/catch: if HR is not installed the action type is unknown).

### 3.5 Analyzers, snapshot, jobs

- `analyzers`: run daily and on demand; return `InsightInput[]` (kind, severity, title,
  detail, recommendation, evidence, `dedupeKey` including the period, optional `proposal`).
  Must return `[]` when there is no data — never invent a finding.
- `snapshot(db, company)`: `{ department, metrics[], highlights[], dataGaps[], evidence[] }` —
  the department's contribution to the daily briefing. Keep it to the 3-6 most important
  metrics; `verified: true` only for values computed from records.
- `jobs`: `{ '<dept>.<job>': async ({ db, job }) => {...} }`, enqueue with `enqueueJob(db, type, payload, { dedupeKey, runAt })`.

### 3.6 Routes

```ts
export function routes(kit: RouteKit): void {
  kit.route({ method: 'GET', path: '/items', roles: ROLE_SETS.staff, query: z.object({ q: z.string().optional() }),
    handler: ({ db, query }) => listItems(db, query) });
  kit.route({ method: 'POST', path: '/items', body: itemInput,          // default roles: founder, admin, manager
    handler: async ({ db, actor, body }) => { const row = await createItem(db, body); await audit(db, actor, {...}); return row; } });
  kit.route({ method: 'POST', path: '/purchase-orders', body: poInput, // consequential → approval engine
    handler: ({ db, actor, body }) => requestAction(db, actor, { actionType: 'operations.place_purchase_order', ... }) });
}
```

Mounted at `/api/v1/<id>`. `kit.route` authenticates, checks roles, validates with zod,
runs the handler in the tenant transaction and maps errors (`notFound('Item')`,
`badRequest('...')`, `conflict('...')`, `forbidden()` from `@transfinity/shared`).
List endpoints return plain arrays. `upload: true` gives `ctx.file` (`{ filename, mimeType, data, fields }`)
and the multipart text fields as `body`. Store files with `storeDocument(db, actor, { filename, mimeType, data, category, ownerType, ownerId, indexInMemory })`
from `@transfinity/company-memory` (encrypted at rest). `kit.publicRoute` is for
unauthenticated endpoints (public careers page, lead capture form): resolve the tenant with
`resolveCompanyBySlug(slug)` and do the work in `withTenant(company.id, ...)`; validate and
rate-limit everything; never return internal fields. CSV import: `parseCsv(text)` from
`@transfinity/shared` returns `Record<string, string>[]`.

### 3.7 Declarative UI (`ui`)

The web app renders each department from `ui: DepartmentUi` (types in
`packages/shared/src/types.ts`): a list of `resources`, each with a `list` endpoint + columns,
an optional `create` form, `rowActions` (with optional form fields, confirmation text,
`approval: true` when it goes to the Founder, `showWhen`), an optional `detail` endpoint, and
page-level `actions`. Paths are relative to `/api/v1` (e.g. `/operations/items`,
`/operations/items/:id/adjust`). Rules: every resource/action must be backed by a real,
tested endpoint; set `approval: true` on anything routed through `requestAction`; column
keys must exist in the rows the endpoint returns (snake_case as returned by SQL is fine);
detail endpoints return a flat-ish object (nested arrays render as sub-tables).
Aim for a complete working screen set for the department's daily use.

### 3.8 Dashboard

`dashboard()` returns a `DashboardSpec`: `kpis` (value, optional changePct, `verified`),
`charts` (`line | bar | pie`, `xKey`, `series`, `data` rows), `tables`, and `notices`
(`limitation` level for anything not implemented or simulated).

## 4. Tests

Integration tests live in `departments/<id>/tests/*.test.ts`, use the real API in-process
and a real PostgreSQL database. Helpers (`tests/helpers/app.ts`): `createCompany()` →
signed-in Founder `Client`; `addUser(founder, 'manager'|'employee'|...)`; `client.ok(method, path, body)`
(throws on non-2xx), `client.get/post/patch/del` (returns `{ status, body }`), `client.upload(path, { filename, contentType, data }, fields)`,
`client.db(fn)` (tenant SQL), `completeOnboarding(client)`, `drainJobs()`, `closeApp` (use in `afterAll`).
Paths are relative to `/api/v1`. Every department's tests must cover: the main workflow
end to end; that a non-Founder request stays pending and nothing happens until the Founder
approves; that rejection changes nothing; that a second company cannot see or touch the
first company's records (expect 404, or an empty list); at least one rule-intent question
answered through `POST /ceo/chat { message }` with evidence, and the "no data" answer; the
analyzer producing an insight from real records (`POST /ceo/analyze`, `GET /ceo/insights`).

Run one department in isolation (own database, only its migrations and module loaded):

```bash
export TF_ONLY_DEPARTMENTS=ceo,<id>
export TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5544/transfinity_test_<id>
npx vitest run --project integration departments/<id>/tests
npx tsc -p departments/<id>/tsconfig.json --noEmit
```

Debug server errors with `TF_DEBUG_ERRORS=1` (prints unhandled exceptions).
