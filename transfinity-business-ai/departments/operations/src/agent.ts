import { z } from 'zod';
import { formatMoney, hashPayload, round2, type EvidenceRef } from '@transfinity/shared';
import type { AgentTool, Analyzer, RequestHandler, RuleIntent, SnapshotProvider } from '@transfinity/ai-core';
import type { ActionHandler } from '@transfinity/approval-engine';
import { applyMovement, findItem, lowStock, stockValuation } from './service';
import { buildPurchaseProposal, listPurchaseOrders, PLACE_PO, placePurchaseOrder } from './purchasing';
import { createIssue, dailyChecklistStatus, listIssues, listShipments } from './processes';

const NO_ITEMS_GAP = 'No inventory items are recorded. Add them in Operations → Inventory (or import a CSV).';

// ------------------------------------------------------------ tools ------------------------------------------------------------

export const tools: AgentTool[] = [
  {
    name: 'operations.get_low_stock',
    department: 'operations',
    kind: 'read',
    description: 'Inventory items at or below their reorder level (or oversold below zero), with quantity already on order and the preferred supplier.',
    input: z.object({ limit: z.number().int().min(1).max(100).optional() }),
    async run(ctx, input) {
      const res = await lowStock(ctx.db, input.limit ?? 25);
      const gaps: string[] = [];
      if (res.totalItems === 0) gaps.push(NO_ITEMS_GAP);
      else if (res.withoutReorderLevel > 0) gaps.push(`${res.withoutReorderLevel} item(s) have no reorder level, so I cannot tell whether they are running low. Set it in Operations → Inventory.`);
      return {
        data: res,
        summary: `${res.items.length} of ${res.totalItems} item(s) low on stock`,
        evidence: [{ kind: 'record', label: 'Stock ledger balances vs reorder levels', ref: 'ops_items:on_hand<=reorder_level', verified: true }],
        dataGaps: gaps,
      };
    },
  },
  {
    name: 'operations.get_stock_valuation',
    department: 'operations',
    kind: 'read',
    description: 'What the stock on hand is worth: quantity on hand × last recorded unit cost, in total and by category.',
    input: z.object({}),
    async run(ctx) {
      const v = await stockValuation(ctx.db);
      const gaps: string[] = [];
      if (v.items === 0) gaps.push(NO_ITEMS_GAP);
      else if (v.uncosted > 0) gaps.push(`${v.uncosted} item(s) in stock have no unit cost, so they count as zero in the valuation. Enter the cost in Operations → Inventory.`);
      return {
        data: v,
        summary: `Stock worth ${formatMoney(v.total, ctx.company.currency)} across ${v.items} item(s)`,
        evidence: [{ kind: 'calculation', label: 'Stock valuation = on hand × last recorded unit cost', ref: 'ops_items:sum(on_hand*unit_cost)', verified: true }],
        dataGaps: gaps,
      };
    },
  },
  {
    name: 'operations.get_stock_level',
    department: 'operations',
    kind: 'read',
    description: 'Current stock of one item by SKU, with its latest ledger movements.',
    input: z.object({ sku: z.string().min(1) }),
    async run(ctx, input) {
      const item = await findItem(ctx.db, { sku: input.sku });
      if (!item) return { data: { known: false, sku: input.sku }, summary: `SKU ${input.sku} is not in inventory`, dataGaps: [`SKU ${input.sku} is not recorded in Operations → Inventory.`] };
      const movements = await ctx.db.query('SELECT direction, qty_delta, balance_after, reason, occurred_at FROM ops_stock_movements WHERE item_id = $1 ORDER BY created_at DESC LIMIT 10', [item.id]);
      return {
        data: { known: true, sku: item.sku, name: item.name, onHand: item.on_hand, unit: item.unit, reorderLevel: item.reorder_level, unitCost: item.unit_cost, isLow: item.is_low, movements },
        summary: `${item.sku}: ${item.on_hand} ${item.unit} on hand`,
        evidence: [{ kind: 'record', label: `Stock ledger for ${item.sku}`, ref: `ops_items:${item.id}`, verified: true }],
      };
    },
  },
  {
    name: 'operations.get_purchase_orders',
    department: 'operations',
    kind: 'read',
    description: 'Purchase orders: waiting for Founder approval, ordered but not fully received, overdue, or all.',
    input: z.object({ status: z.enum(['open', 'pending_approval', 'ordered', 'partially_received', 'received', 'cancelled', 'overdue']).optional() }),
    async run(ctx, input) {
      const rows = await listPurchaseOrders(ctx.db, ctx.company.today, { status: input.status ?? 'open' });
      return {
        data: rows,
        summary: `${rows.length} purchase order(s) (${input.status ?? 'open'})`,
        evidence: [{ kind: 'record', label: 'Purchase orders and pending purchase approvals', ref: `ops_purchase_orders:${input.status ?? 'open'}`, verified: true }],
      };
    },
  },
  {
    name: 'operations.get_open_issues',
    department: 'operations',
    kind: 'read',
    description: 'Operational issues that are not resolved yet, most severe first.',
    input: z.object({}),
    async run(ctx) {
      const rows = await listIssues(ctx.db, { status: 'unresolved' });
      return { data: rows, summary: `${rows.length} unresolved operational issue(s)`, evidence: [{ kind: 'record', label: 'Operational issues log', ref: 'ops_issues:status<>resolved', verified: true }] };
    },
  },
  {
    name: 'operations.get_checklist_status',
    department: 'operations',
    kind: 'read',
    description: "Progress of today's daily checklists (steps done / total).",
    input: z.object({}),
    async run(ctx) {
      const rows = await dailyChecklistStatus(ctx.db, ctx.company.today);
      return {
        data: rows,
        summary: rows.length ? `${rows.filter((r) => r.done >= r.steps).length} of ${rows.length} daily checklist(s) completed today` : 'No daily checklist is set up',
        evidence: [{ kind: 'record', label: `Checklist runs for ${ctx.company.today}`, ref: `ops_checklist_runs:${ctx.company.today}`, verified: true }],
        dataGaps: rows.length ? [] : ['No daily checklist exists. Create one in Operations → Checklists.'],
      };
    },
  },
  {
    name: 'operations.get_shipments',
    department: 'operations',
    kind: 'read',
    description: 'Shipments and deliveries that are still open (pending, in transit or delayed). Statuses are entered by staff; no carrier system is connected.',
    input: z.object({}),
    async run(ctx) {
      const rows = await listShipments(ctx.db, ctx.company.today, { status: 'open' });
      return { data: rows, summary: `${rows.length} open shipment(s), ${rows.filter((r) => r.overdue).length} past the expected date`, evidence: [{ kind: 'record', label: 'Shipment tracking records (manual statuses)', ref: 'ops_shipments:open', verified: true }] };
    },
  },
  {
    name: 'operations.log_issue',
    department: 'operations',
    kind: 'draft',
    description: 'Record an operational issue in the internal issues log (internal note only; assigns nothing and contacts nobody).',
    input: z.object({ title: z.string().min(3).max(200), description: z.string().max(2000).optional(), severity: z.enum(['low', 'medium', 'high', 'critical']).optional(), category: z.string().max(60).optional(), relatedSku: z.string().max(80).optional() }),
    async run(ctx, input) {
      const row = await createIssue(ctx.db, { kind: 'agent', agentId: 'operations', runId: ctx.runId }, input);
      return { data: { id: row.id, status: row.status }, summary: `Issue logged: ${row.title}` };
    },
  },
  {
    name: 'operations.propose_purchase_order',
    department: 'operations',
    kind: 'propose',
    description: 'Ask the Founder to approve a purchase order to a supplier. Checks the budget with Finance first. Nothing is ordered until the Founder approves.',
    input: z.object({
      supplierId: z.uuid(),
      items: z.array(z.object({ sku: z.string().min(1), qty: z.number().positive(), unitCost: z.number().nonnegative().optional() })).min(1).max(50),
      reason: z.string().min(5).max(500),
      expectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      emailSupplier: z.boolean().optional(),
    }),
    async run(ctx, input) {
      const { proposal, budget } = await buildPurchaseProposal(ctx.db, ctx.company, input);
      const approval = await ctx.propose(proposal);
      return {
        data: { approvalId: approval.id, status: approval.status, total: proposal.costEstimate, budgetCheck: budget.text },
        summary: 'Approval requested from the Founder',
        proposals: [approval],
        evidence: proposal.evidence,
        dataGaps: budget.known ? [] : [budget.text],
      };
    },
  },
];

// ------------------------------------------------------------ actions ------------------------------------------------------------

export const actions: ActionHandler[] = [placePurchaseOrder];

// ------------------------------------------------------------ orchestration requests ------------------------------------------------------------

const stockLevelPayload = z.object({ sku: z.string().min(1) });
const adjustPayload = z.object({ sku: z.string().min(1), qtyDelta: z.number().refine((n) => n !== 0, 'qtyDelta must not be zero'), reason: z.string().min(1).max(500), sourceType: z.string().min(1).max(80), sourceId: z.string().min(1).max(200) });

export const requests: Record<string, RequestHandler> = {
  stock_level: async ({ db, payload }) => {
    const { sku } = stockLevelPayload.parse(payload);
    const item = await findItem(db, { sku });
    if (!item) return { response: { known: false, sku } };
    return {
      response: { known: true, sku: item.sku, name: item.name, onHand: item.on_hand, reorderLevel: item.reorder_level },
      evidence: [{ kind: 'record', label: `Stock ledger for ${item.sku}`, ref: `ops_items:${item.id}`, verified: true }],
    };
  },
  /** Stock change caused by another department's record (e.g. an online order). Idempotent on sourceType + sourceId per SKU. */
  adjust_stock: async ({ db, from, payload }) => {
    const p = adjustPayload.parse(payload);
    const item = await findItem(db, { sku: p.sku });
    if (!item) return { response: { known: false } };
    const out = await applyMovement(db, { kind: 'agent', agentId: from }, { itemId: item.id, direction: p.qtyDelta > 0 ? 'in' : 'out', qtyDelta: p.qtyDelta, reason: p.reason, sourceType: p.sourceType, sourceId: p.sourceId, allowNegative: true });
    return {
      response: { known: true, onHand: out.item.on_hand, duplicate: out.duplicate },
      evidence: [{ kind: 'record', label: `Stock ledger entry for ${item.sku}`, ref: `ops_stock_movements:${out.movement.id}`, verified: true }],
    };
  },
};

// ------------------------------------------------------------ rule intents ------------------------------------------------------------

const STOCK_WORDS = ['stock', 'inventory', 'சரக்', 'கையிருப்', 'இருப்பு', 'ஸ்டாக்'];

export const intents: RuleIntent[] = [
  {
    id: 'operations.low_stock',
    department: 'operations',
    description: 'Items that are running low and need reordering',
    examples: ['What stock is running low?', 'எந்த சரக்கு குறைவாக உள்ளது?'],
    match: [STOCK_WORDS, ['running low', 'run low', ' low ', 'running out', 'run out', 'reorder', 'shortage', 'out of stock', 'குறைவ', 'குறைந்', 'தீர்ந்', 'பற்றாக்குறை']],
    async handle(ctx) {
      const res = await ctx.callTool<Awaited<ReturnType<typeof lowStock>>>('operations.get_low_stock', { limit: 15 });
      const { items, totalItems, withoutReorderLevel } = res.data;
      const ta = ctx.lang === 'ta';
      if (totalItems === 0) return { answer: ta ? 'சரக்குப் பொருட்கள் எதுவும் இன்னும் பதிவு செய்யப்படவில்லை, எனவே எது குறைவாக உள்ளது என்று என்னால் சொல்ல முடியாது. Operations → Inventory-இல் பொருட்களைச் சேர்க்கவும்.' : 'No inventory items are recorded yet, so I cannot say what is running low. Add your items in Operations → Inventory or import a CSV.' };
      const note = withoutReorderLevel ? (ta ? `\n(${withoutReorderLevel} பொருளுக்கு மறு-ஆர்டர் அளவு அமைக்கப்படவில்லை.)` : `\n(${withoutReorderLevel} item(s) have no reorder level set, so they cannot be judged.)`) : '';
      if (items.length === 0) return { answer: (ta ? `பதிவான ${totalItems} பொருட்களில் எதுவும் மறு-ஆர்டர் அளவுக்குக் கீழே இல்லை.` : `None of the ${totalItems} recorded item(s) is at or below its reorder level.`) + note };
      const lines = items.map((i: any) => `• ${i.sku} — ${i.name}: ${i.on_hand} ${i.unit} (${ta ? 'மறு-ஆர்டர் அளவு' : 'reorder level'} ${i.reorder_level}${i.on_order > 0 ? (ta ? `, ஆர்டரில் ${i.on_order}` : `, ${i.on_order} on order`) : ''}${i.preferred_supplier ? `, ${i.preferred_supplier}` : ''})`);
      const head = ta ? `${items.length} பொருள்(கள்) குறைவான சரக்கில் உள்ளன (மொத்தம் ${totalItems} பொருட்களில்):` : `${items.length} item(s) are running low (out of ${totalItems} recorded):`;
      const uncovered = items.filter((i: any) => !(i.on_order > 0));
      return {
        answer: `${head}\n${lines.join('\n')}${note}`,
        recommendations: uncovered.length ? [ta ? `${uncovered.length} பொருளுக்கு இன்னும் கொள்முதல் ஆணை இல்லை — Operations → Purchase orders-இல் கோரிக்கை உருவாக்கவும் (நிறுவனர் அனுமதி தேவை).` : `${uncovered.length} of them have nothing on order — raise a purchase order in Operations → Purchase orders (it goes to the Founder for approval).`] : [],
      };
    },
  },
  {
    id: 'operations.stock_value',
    department: 'operations',
    description: 'What the stock on hand is worth',
    examples: ['What is our inventory worth?', 'நமது சரக்கின் மதிப்பு என்ன?'],
    match: [STOCK_WORDS, ['worth', 'value', 'valuation', 'மதிப்']],
    async handle(ctx) {
      const v = (await ctx.callTool<Awaited<ReturnType<typeof stockValuation>>>('operations.get_stock_valuation')).data;
      const ta = ctx.lang === 'ta';
      if (v.items === 0) return { answer: ta ? 'சரக்குப் பொருட்கள் எதுவும் பதிவு செய்யப்படவில்லை, எனவே சரக்கின் மதிப்பைக் கணக்கிட முடியாது. Operations → Inventory-இல் பொருட்களைச் சேர்க்கவும்.' : 'No inventory items are recorded, so I cannot value the stock. Add your items in Operations → Inventory.' };
      const money = (n: number) => formatMoney(n, ctx.company.currency);
      const cats = v.byCategory.filter((c) => c.value > 0).slice(0, 6).map((c) => `• ${c.category}: ${money(c.value)}`);
      const head = ta ? `கையிருப்பில் உள்ள சரக்கின் மதிப்பு ${money(v.total)} (${v.items} பொருட்கள்; கையிருப்பு × கடைசியாகப் பதிவான அலகு விலை).` : `The stock on hand is worth ${money(v.total)} across ${v.items} item(s) (quantity on hand × last recorded unit cost).`;
      const gap = v.uncosted ? (ta ? `\n${v.uncosted} பொருளுக்கு அலகு விலை இல்லை; அவை பூஜ்யமாகக் கணக்கிடப்பட்டன.` : `\n${v.uncosted} item(s) in stock have no unit cost and count as zero.`) : '';
      return { answer: `${head}${cats.length ? `\n${cats.join('\n')}` : ''}${gap}` };
    },
  },
  {
    id: 'operations.pending_purchase_orders',
    department: 'operations',
    description: 'Purchase orders waiting for approval or delivery',
    examples: ['Which purchase orders are pending?', 'எந்த கொள்முதல் ஆணைகள் நிலுவையில் உள்ளன?'],
    match: [['purchase order', ' po ', ' pos ', 'supplier order', 'கொள்முதல்'], ['pending', 'open', 'waiting', 'outstanding', 'overdue', 'not received', 'status', 'நிலுவை', 'காத்திரு', 'நிலை']],
    async handle(ctx) {
      const rows = (await ctx.callTool<any[]>('operations.get_purchase_orders', { status: 'open' })).data;
      const ta = ctx.lang === 'ta';
      if (rows.length === 0) return { answer: ta ? 'நிலுவையில் உள்ள கொள்முதல் ஆணைகள் எதுவும் பதிவில் இல்லை.' : 'There are no pending purchase orders on record: nothing is waiting for approval and nothing ordered is still to be received.' };
      const money = (n: number) => formatMoney(n, ctx.company.currency);
      const waiting = rows.filter((r) => r.status === 'pending_approval');
      const ordered = rows.filter((r) => r.status !== 'pending_approval');
      const parts: string[] = [ta ? `${rows.length} கொள்முதல் ஆணை(கள்) நிலுவையில் உள்ளன (மொத்தம் ${money(round2(rows.reduce((s, r) => s + r.total, 0)))}).` : `${rows.length} purchase order(s) are pending (${money(round2(rows.reduce((s, r) => s + r.total, 0)))} in total).`];
      if (waiting.length) parts.push((ta ? 'உங்கள் அனுமதிக்காகக் காத்திருப்பவை (இன்னும் ஆர்டர் செய்யப்படவில்லை):' : 'Waiting for your approval (not ordered yet):') + '\n' + waiting.map((r) => `• ${r.supplier_name} — ${money(r.total)}`).join('\n'));
      if (ordered.length) parts.push((ta ? 'ஆர்டர் செய்யப்பட்டு, சரக்கு இன்னும் வர வேண்டியவை:' : 'Ordered, goods still to arrive:') + '\n' + ordered.map((r) => `• ${r.po_number} — ${r.supplier_name}, ${money(r.total)}, ${r.status}${r.expected_date ? `, ${ta ? 'எதிர்பார்ப்பு' : 'expected'} ${r.expected_date}` : ''}${r.overdue ? (ta ? ' — தாமதம்' : ' — OVERDUE') : ''}`).join('\n'));
      return { answer: parts.join('\n') };
    },
  },
];

// ------------------------------------------------------------ analyzers ------------------------------------------------------------

export const analyzers: Analyzer[] = [
  {
    id: 'operations.low_stock',
    department: 'operations',
    description: 'Items at or below their reorder level; proposes a reorder from the preferred supplier (the proposal waits for the Founder).',
    async run({ db, company }) {
      const rows = await db.query<any>(
        `SELECT i.id, i.sku, i.name, i.unit, i.on_hand, i.reorder_level, i.reorder_qty, i.unit_cost, i.preferred_supplier_id, s.name AS supplier_name, s.status AS supplier_status,
                to_char(date_trunc('week', $1::date), 'YYYY-MM-DD') AS week
         FROM ops_items i LEFT JOIN ops_suppliers s ON s.id = i.preferred_supplier_id
         WHERE i.status = 'active' AND ((i.reorder_level > 0 AND i.on_hand <= i.reorder_level) OR i.on_hand < 0)
           AND NOT EXISTS (SELECT 1 FROM ops_purchase_order_lines l JOIN ops_purchase_orders p ON p.id = l.purchase_order_id
                           WHERE l.item_id = i.id AND p.status IN ('ordered', 'partially_received') AND l.qty_received < l.qty_ordered)
           AND NOT EXISTS (SELECT 1 FROM approvals a, jsonb_array_elements(a.payload->'items') it
                           WHERE a.action_type = '${PLACE_PO}' AND a.status IN ('pending', 'approved', 'executing') AND lower(it->>'sku') = lower(i.sku))
         ORDER BY i.sku LIMIT 200`,
        [company.today],
      );
      if (rows.length === 0) return [];
      const week = rows[0].week;
      const describe = (r: any) => `${r.sku} ${r.name}: ${r.on_hand} ${r.unit} on hand, reorder level ${r.reorder_level}`;
      const evidenceFor = (list: any[]): EvidenceRef[] => [{ kind: 'record', label: `Stock ledger balances for ${list.map((r) => r.sku).join(', ')}`, ref: `ops_items:${list.map((r) => r.id).join(',')}`, verified: true }];
      const out: Awaited<ReturnType<Analyzer['run']>> = [];

      const orderable = rows.filter((r) => r.preferred_supplier_id && r.supplier_status === 'active' && r.reorder_qty > 0 && r.unit_cost > 0);
      const bySupplier = new Map<string, any[]>();
      for (const r of orderable) bySupplier.set(r.preferred_supplier_id, [...(bySupplier.get(r.preferred_supplier_id) ?? []), r]);
      for (const [supplierId, list] of bySupplier) {
        const { proposal } = await buildPurchaseProposal(db, company, {
          supplierId,
          items: list.map((r) => ({ sku: r.sku, qty: r.reorder_qty, unitCost: r.unit_cost })),
          reason: `${list.length} item(s) are at or below their reorder level and nothing is on order for them.`,
        });
        out.push({
          kind: 'low_stock',
          severity: list.some((r) => r.on_hand <= 0) ? 'critical' : 'warning',
          title: `${list.length} item(s) from ${list[0].supplier_name} are running low`,
          detail: list.map(describe).join('; '),
          recommendation: `Approve the proposed reorder from ${list[0].supplier_name} (${formatMoney(proposal.costEstimate ?? 0, company.currency)}) or change the quantities in Operations → Purchase orders.`,
          evidence: evidenceFor(list),
          dedupeKey: `ops-low-stock:${supplierId}:${week}:${hashPayload(list.map((r) => r.sku)).slice(0, 12)}`,
          proposal,
        });
      }
      const rest = rows.filter((r) => !orderable.includes(r));
      if (rest.length) {
        out.push({
          kind: 'low_stock',
          severity: rest.some((r) => r.on_hand <= 0) ? 'critical' : 'warning',
          title: `${rest.length} item(s) are running low and cannot be reordered automatically`,
          detail: rest.map(describe).join('; '),
          recommendation: 'Set a preferred supplier, a reorder quantity and a unit cost on these items (Operations → Inventory) so a reorder can be proposed, or raise a purchase order yourself.',
          evidence: evidenceFor(rest),
          dedupeKey: `ops-low-stock:none:${week}:${hashPayload(rest.map((r) => r.sku)).slice(0, 12)}`,
        });
      }
      return out;
    },
  },
  {
    id: 'operations.dead_stock',
    department: 'operations',
    description: 'Stock that has not moved for 60 days.',
    async run({ db, company }) {
      const rows = await db.query<any>(
        `SELECT id, sku, name, on_hand, unit, round(on_hand * unit_cost, 2) AS value, last_movement_at::date AS last_moved
         FROM ops_items WHERE status = 'active' AND on_hand > 0 AND last_movement_at < now() - interval '60 days'
         ORDER BY on_hand * unit_cost DESC LIMIT 50`,
      );
      if (rows.length === 0) return [];
      const value = round2(rows.reduce((s, r) => s + r.value, 0));
      return [
        {
          kind: 'dead_stock',
          severity: 'opportunity',
          title: `${rows.length} item(s) have not moved in 60 days (${formatMoney(value, company.currency)} tied up)`,
          detail: rows.slice(0, 8).map((r) => `${r.sku} ${r.name}: ${r.on_hand} ${r.unit}, last movement ${r.last_moved}`).join('; '),
          recommendation: 'Review these items: a clearance price, a bundle or a lower reorder level would free the cash. Any price change or promotion needs your approval.',
          evidence: [{ kind: 'record', label: 'Stock ledger: last movement older than 60 days', ref: `ops_items:${rows.map((r) => r.id).join(',')}`, verified: true }],
          dedupeKey: `ops-dead-stock:${company.today.slice(0, 7)}:${hashPayload(rows.map((r) => r.sku)).slice(0, 12)}`,
        },
      ];
    },
  },
  {
    id: 'operations.overdue_purchase_orders',
    department: 'operations',
    description: 'Purchase orders past their expected delivery date that are not fully received.',
    async run({ db, company }) {
      const rows = await db.query<any>(
        `SELECT id, po_number, supplier_name, total, expected_date, ($1::date - expected_date) AS days_late
         FROM ops_purchase_orders WHERE status IN ('ordered', 'partially_received') AND expected_date < $1::date ORDER BY expected_date LIMIT 25`,
        [company.today],
      );
      if (rows.length === 0) return [];
      return [
        {
          kind: 'overdue_purchase_orders',
          severity: 'warning',
          title: `${rows.length} purchase order(s) are overdue`,
          detail: rows.map((r) => `${r.po_number} from ${r.supplier_name} (${formatMoney(r.total, company.currency)}) was expected ${r.expected_date} — ${r.days_late} day(s) late`).join('; '),
          recommendation: 'Check with the supplier and record the goods receipt when the stock arrives. A written follow-up to the supplier needs your approval.',
          evidence: [{ kind: 'record', label: 'Purchase orders past their expected date', ref: `ops_purchase_orders:${rows.map((r) => r.id).join(',')}`, verified: true }],
          dedupeKey: `ops-overdue-po:${company.today}:${hashPayload(rows.map((r) => r.id)).slice(0, 12)}`,
        },
      ];
    },
  },
  {
    id: 'operations.checklist_incomplete',
    department: 'operations',
    description: "Daily checklists that are not completed today (only when a daily checklist exists).",
    async run({ db, company }) {
      const rows = (await dailyChecklistStatus(db, company.today)).filter((r) => r.done < r.steps);
      if (rows.length === 0) return [];
      return [
        {
          kind: 'checklist_incomplete',
          severity: 'info',
          title: `${rows.length} daily checklist(s) not completed today`,
          detail: rows.map((r) => `${r.name}: ${r.done} of ${r.steps} step(s) done${r.started ? '' : ' (not started)'}`).join('; '),
          recommendation: 'Ask the team to finish the open steps in Operations → Today\'s checklist.',
          evidence: [{ kind: 'record', label: `Checklist runs for ${company.today}`, ref: `ops_checklist_runs:${company.today}`, verified: true }],
          dedupeKey: `ops-checklist-incomplete:${company.today}`,
        },
      ];
    },
  },
];

// ------------------------------------------------------------ snapshot ------------------------------------------------------------

export const snapshot: SnapshotProvider = async (db, company) => {
  const c = await db.one<any>(
    `SELECT (SELECT count(*)::int FROM ops_items WHERE status = 'active') AS items,
            (SELECT COALESCE(sum(on_hand * unit_cost) FILTER (WHERE on_hand > 0), 0) FROM ops_items WHERE status = 'active') AS stock_value,
            (SELECT count(*)::int FROM ops_items i WHERE i.status = 'active' AND ((i.reorder_level > 0 AND i.on_hand <= i.reorder_level) OR i.on_hand < 0)) AS low,
            (SELECT count(*)::int FROM ops_purchase_orders WHERE status IN ('ordered', 'partially_received')) AS open_pos,
            (SELECT count(*)::int FROM ops_purchase_orders WHERE status IN ('ordered', 'partially_received') AND expected_date < $1::date) AS overdue_pos,
            (SELECT count(*)::int FROM approvals WHERE action_type = '${PLACE_PO}' AND status = 'pending') AS pending_pos,
            (SELECT count(*)::int FROM ops_issues WHERE status <> 'resolved') AS open_issues`,
    [company.today],
  );
  const checklists = await dailyChecklistStatus(db, company.today);
  const metrics: Awaited<ReturnType<SnapshotProvider>>['metrics'] = [];
  const highlights: string[] = [];
  const dataGaps: string[] = [];
  if (c.items === 0) dataGaps.push(NO_ITEMS_GAP);
  else {
    metrics.push({ key: 'stock_value', label: 'Stock value (at last unit cost)', value: round2(c.stock_value), unit: company.currency, verified: true });
    metrics.push({ key: 'low_stock', label: 'Items running low', value: c.low, verified: true });
    if (c.low > 0) highlights.push(`${c.low} of ${c.items} inventory item(s) are at or below their reorder level.`);
  }
  metrics.push({ key: 'open_purchase_orders', label: 'Purchase orders awaiting delivery', value: c.open_pos, verified: true });
  if (c.pending_pos > 0) highlights.push(`${c.pending_pos} purchase order(s) are waiting for your approval.`);
  if (c.overdue_pos > 0) highlights.push(`${c.overdue_pos} purchase order(s) are past their expected delivery date.`);
  metrics.push({ key: 'open_issues', label: 'Unresolved operational issues', value: c.open_issues, verified: true });
  if (checklists.length) {
    const done = checklists.filter((r) => r.done >= r.steps).length;
    metrics.push({ key: 'checklists_today', label: "Today's daily checklists completed", value: `${done}/${checklists.length}`, verified: true });
  }
  return {
    department: 'operations',
    metrics,
    highlights,
    dataGaps,
    evidence: [{ kind: 'record', label: 'Operations records (stock ledger, purchase orders, issues, checklists)', ref: `operations:snapshot:${company.today}`, verified: true }],
  };
};
