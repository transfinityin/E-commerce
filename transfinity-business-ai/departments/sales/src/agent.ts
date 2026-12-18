import { z } from 'zod';
import { addDays, formatMoney, round2, startOfMonth, type EvidenceRef } from '@transfinity/shared';
import { audit } from '@transfinity/database';
import { queueOutboundMessage, verifyOutboundMessages, type ActionHandler } from '@transfinity/approval-engine';
import type { AgentTool, Analyzer, CompanyContext, RequestHandler, RuleIntent, SnapshotProvider } from '@transfinity/ai-core';
import { analyzeChange, dailyComparison, hasSales, pipelineSummary, resolvePeriods, salesSummary, STALE_DEAL_DAYS, targetAttainment, topProducts } from './analysis';
import { createDeal, getSettings, quoteTotals, recordSale, renderQuotation, STAGE_LABEL, type DealStage, type QuoteItem } from './service';

const NO_SALES_GAP = 'No sales are recorded yet. Record them in Sales → Daily sales entry, or import a CSV in Sales → Recorded sales.';
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const money = (n: number, c: CompanyContext) => formatMoney(n, c.currency);
const signed = (n: number | null) => (n === null ? 'n/a' : `${n > 0 ? '+' : ''}${n}%`);
const ordersRef = (from: string, to: string): EvidenceRef => ({ kind: 'record', label: `Recorded sales ${from === to ? from : `${from} to ${to}`}`, ref: `sales_orders:${from}..${to}`, verified: true });

// ------------------------------------------------------------ tools ------------------------------------------------------------

export const tools: AgentTool[] = [
  {
    name: 'sales.get_daily_comparison',
    department: 'sales',
    kind: 'read',
    description: "Today's recorded sales compared with yesterday, the same weekday last week and the average of the previous 7 days.",
    input: z.object({ date: isoDate.optional() }),
    async run(ctx, input) {
      const date = input.date ?? ctx.company.today;
      const data = await dailyComparison(ctx.db, date);
      const any = await hasSales(ctx.db);
      return {
        data: { ...data, anySalesRecorded: any },
        summary: any ? `Sales on ${date}: ${data.today} from ${data.todayCount} bill(s); yesterday ${data.yesterday}` : 'No sales recorded',
        evidence: any ? [ordersRef(addDays(date, -7), date)] : [],
        dataGaps: any ? [] : [NO_SALES_GAP],
      };
    },
  },
  {
    name: 'sales.get_sales_summary',
    department: 'sales',
    kind: 'read',
    description: 'Recorded sales total, bill count, per-day and per-channel totals for a date range (default: this month so far).',
    input: z.object({ from: isoDate.optional(), to: isoDate.optional() }),
    async run(ctx, input) {
      const to = input.to ?? ctx.company.today;
      const from = input.from ?? startOfMonth(to);
      const data = await salesSummary(ctx.db, from, to);
      return {
        data,
        summary: `${data.total} from ${data.count} bill(s) between ${from} and ${to}`,
        evidence: data.count ? [ordersRef(from, to)] : [],
        dataGaps: data.count ? [] : [(await hasSales(ctx.db)) ? `No sales are recorded between ${from} and ${to}.` : NO_SALES_GAP],
      };
    },
  },
  {
    name: 'sales.analyze_sales_change',
    department: 'sales',
    kind: 'read',
    description:
      'Measured decomposition of the change in recorded sales between two periods: number of bills, average bill value, by channel and by product, naming the largest negative contributors. period: day (today vs yesterday), week (last 7 days vs the 7 before), month (month to date vs the same days last month). It reports what changed, never guesses why.',
    input: z.object({ period: z.enum(['day', 'week', 'month']).optional() }),
    async run(ctx, input) {
      const p = resolvePeriods(input.period ?? 'week', ctx.company.today);
      const data = await analyzeChange(ctx.db, p.current, p.previous);
      const any = data.current.count + data.previous.count > 0;
      return {
        data: { ...data, label: p.label, previousLabel: p.previousLabel },
        summary: any ? `Sales ${p.label}: ${data.current.total} vs ${data.previous.total} ${p.previousLabel} (${signed(data.changePct)})` : 'No sales recorded in either period',
        evidence: any
          ? [ordersRef(p.current.from, p.current.to), ordersRef(p.previous.from, p.previous.to), { kind: 'calculation', label: 'Change split into bills x average bill value, by channel and by product', verified: true }]
          : [],
        dataGaps: any ? data.dataGaps : [(await hasSales(ctx.db)) ? `No sales are recorded between ${p.previous.from} and ${p.current.to}.` : NO_SALES_GAP],
      };
    },
  },
  {
    name: 'sales.get_top_products',
    department: 'sales',
    kind: 'read',
    description: 'Best-selling products by recorded revenue (from sales recorded with line items). Default: last 30 days.',
    input: z.object({ days: z.number().int().min(1).max(366).optional(), limit: z.number().int().min(1).max(50).optional() }),
    async run(ctx, input) {
      const to = ctx.company.today;
      const from = addDays(to, -((input.days ?? 30) - 1));
      const data = await topProducts(ctx.db, from, to, input.limit ?? 10);
      const gaps: string[] = [];
      if (data.products.length === 0) {
        gaps.push(data.totalSales > 0 ? `Sales between ${from} and ${to} were recorded as totals without products. Record sales with line items (Sales → Recorded sales → Record a sale) to rank products.` : NO_SALES_GAP);
      } else if (data.itemisedSales < data.totalSales * 0.9) {
        gaps.push(`The ranking covers ${Math.round((data.itemisedSales / data.totalSales) * 100)}% of sales value in the period; the rest was recorded without products.`);
      }
      return {
        data,
        summary: data.products.length ? `Top product: ${data.products[0].name} (${data.products[0].revenue})` : 'No product-level sales recorded',
        evidence: data.products.length ? [{ kind: 'record', label: `Sale line items ${from} to ${to}`, ref: `sales_order_items:${from}..${to}`, verified: true }] : [],
        dataGaps: gaps,
      };
    },
  },
  {
    name: 'sales.get_target_attainment',
    department: 'sales',
    kind: 'read',
    description: "This month's sales target, recorded sales so far, attainment % and a straight-line month-end projection (the projection is an estimate).",
    input: z.object({}),
    async run(ctx) {
      const data = await targetAttainment(ctx.db, ctx.company.today);
      const evidence: EvidenceRef[] = [ordersRef(`${data.month}-01`, ctx.company.today)];
      if (data.target) evidence.push({ kind: 'record', label: `Sales target ${data.month}`, ref: `sales_targets:${data.month}`, verified: true });
      evidence.push({ kind: 'calculation', label: 'Month-end projection = month-to-date daily rate x days in month (estimate)', verified: false, confidence: data.daysElapsed >= 10 ? 'medium' : 'low' });
      return {
        data,
        summary: data.target ? `${data.attainmentPct}% of the ${data.month} target achieved` : `No target set for ${data.month}`,
        evidence,
        dataGaps: data.target ? [] : [`No sales target is set for ${data.month}. Set one in Sales → Targets.`],
      };
    },
  },
  {
    name: 'sales.get_pipeline',
    department: 'sales',
    kind: 'read',
    description: `Open deals by stage with value, win rate over deals closed in the last 90 days, loss reasons and deals with no activity for ${STALE_DEAL_DAYS} days.`,
    input: z.object({}),
    async run(ctx) {
      const data = await pipelineSummary(ctx.db);
      return {
        data,
        summary: `${data.openCount} open deal(s) worth ${data.openValue}; win rate ${data.winRatePct === null ? 'n/a' : `${data.winRatePct}%`}`,
        evidence: data.totalDeals ? [{ kind: 'record', label: 'Deals pipeline', ref: 'sales_deals', verified: true }] : [],
        dataGaps: data.totalDeals ? [] : ['No deals are recorded. Add them in Sales → Deals pipeline.'],
      };
    },
  },
  {
    name: 'sales.add_deal_note',
    department: 'sales',
    kind: 'draft',
    description: 'Save an internal note on a deal (not visible to the customer).',
    input: z.object({ dealId: z.uuid(), note: z.string().min(3).max(2000) }),
    async run(ctx, input) {
      const deal = await ctx.db.maybeOne<any>('SELECT id, title FROM sales_deals WHERE id = $1', [input.dealId]);
      if (!deal) return { data: null, summary: 'Deal not found', dataGaps: ['That deal does not exist in this company.'] };
      const row = await ctx.db.insert<any>('sales_deal_activities', { deal_id: deal.id, kind: 'note', note: `[AI note] ${input.note}` });
      await audit(ctx.db, { kind: 'agent', agentId: 'sales', runId: ctx.runId }, { action: 'sales.deal.activity', entityType: 'sales_deal', entityId: deal.id, summary: `AI note saved on deal "${deal.title}"` });
      return { data: { activityId: row.id }, summary: 'Note saved on the deal' };
    },
  },
  {
    name: 'sales.propose_send_quotation',
    department: 'sales',
    kind: 'propose',
    description: 'Ask the Founder to approve sending an existing draft quotation to the customer by email or WhatsApp. Nothing is sent until the Founder approves.',
    input: z.object({ quotationId: z.uuid(), channel: z.enum(['email', 'whatsapp']), reason: z.string().min(5) }),
    async run(ctx, input) {
      const q = await ctx.db.maybeOne<any>('SELECT * FROM sales_quotations WHERE id = $1', [input.quotationId]);
      if (!q) return { data: null, summary: 'Quotation not found', dataGaps: ['That quotation does not exist in this company.'] };
      const to = input.channel === 'email' ? q.customer_email : q.customer_phone;
      if (!to) return { data: null, summary: 'No contact detail', dataGaps: [`Quotation ${q.quote_no} has no customer ${input.channel === 'email' ? 'email address' : 'phone number'}. Add it in Sales → Quotations.`] };
      const approval = await ctx.propose({
        actionType: 'sales.send_quotation',
        title: `Send quotation ${q.quote_no} to ${q.customer_name} by ${input.channel}`,
        summary: `${input.reason}\n\nQuotation ${q.quote_no}: total ${money(q.total, ctx.company)}, valid until ${q.valid_until}.`,
        payload: { quotationId: q.id, channel: input.channel, to },
        evidence: [{ kind: 'record', label: `Quotation ${q.quote_no}`, ref: `sales_quotations:${q.id}`, verified: true }],
        benefits: [input.reason],
        risks: ['The quotation is a price commitment to the customer until its validity date.'],
        relatedType: 'sales_quotation',
        relatedId: q.id,
      });
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Approval requested from the Founder', proposals: [approval] };
    },
  },
  {
    name: 'sales.propose_price_change',
    department: 'sales',
    kind: 'propose',
    description: 'Ask the Founder to approve changing the price of a product in the price list. The price does not change until the Founder approves.',
    input: z.object({ productId: z.uuid(), newPrice: z.number().nonnegative(), reason: z.string().min(5) }),
    async run(ctx, input) {
      const p = await ctx.db.maybeOne<any>('SELECT id, name, unit_price FROM sales_products WHERE id = $1', [input.productId]);
      if (!p) return { data: null, summary: 'Product not found', dataGaps: ['That product does not exist in the price list.'] };
      const approval = await ctx.propose({
        actionType: 'sales.change_price',
        title: `Change price of ${p.name}: ${money(p.unit_price, ctx.company)} → ${money(input.newPrice, ctx.company)}`,
        summary: input.reason,
        payload: { productId: p.id, newPrice: round2(input.newPrice), reason: input.reason },
        evidence: [{ kind: 'record', label: `Price list: ${p.name}`, ref: `sales_products:${p.id}`, verified: true }],
        risks: ['A price change affects every future sale and quotation of this product.'],
        relatedType: 'sales_product',
        relatedId: p.id,
      });
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Approval requested from the Founder', proposals: [approval] };
    },
  },
];

// ------------------------------------------------------------ actions ------------------------------------------------------------

const sendQuotationPayload = z.object({ quotationId: z.uuid(), channel: z.enum(['email', 'whatsapp']), to: z.string().min(3).max(200), coverNote: z.string().max(2000).optional() });
const changePricePayload = z.object({ productId: z.uuid(), newPrice: z.number().nonnegative(), newTaxRate: z.number().min(0).max(100).optional(), reason: z.string().min(3).max(1000) });
const discountPayload = z.object({ quotationId: z.uuid(), discountPct: z.number().positive().max(100), discountAmount: z.number().nonnegative().optional(), reason: z.string().min(3).max(1000) });
const policyPayload = z.object({ thresholdPct: z.number().min(0).max(100), reason: z.string().min(3).max(1000) });
const assignPayload = z.object({ dealId: z.uuid(), ownerId: z.uuid() });

export const actions: ActionHandler[] = [
  {
    type: 'sales.send_quotation',
    department: 'sales',
    title: 'Send a quotation to a customer',
    description: 'Email or WhatsApp a saved quotation to the customer. The quotation is a price commitment until its validity date.',
    riskLevel: 'medium',
    payload: sendQuotationPayload,
    async execute({ db, approval, payload }) {
      const q = await db.maybeOne<any>('SELECT q.*, (now() AT TIME ZONE c.timezone)::date::text AS today, c.name AS company_name, c.currency FROM sales_quotations q JOIN companies c ON c.id = q.company_id WHERE q.id = $1', [payload.quotationId]);
      if (!q) throw new Error('The quotation no longer exists');
      if (q.status === 'accepted' || q.status === 'declined') throw new Error(`Quotation ${q.quote_no} was already ${q.status} by the customer`);
      if (q.valid_until && q.valid_until < q.today) throw new Error(`Quotation ${q.quote_no} expired on ${q.valid_until}. Create a new quotation.`);
      const { messageId } = await queueOutboundMessage(db, approval, {
        channel: payload.channel,
        to: payload.to,
        toName: q.customer_name,
        subject: `Quotation ${q.quote_no} from ${q.company_name}`,
        body: renderQuotation(q, { name: q.company_name, currency: q.currency }, payload.coverNote),
        relatedType: 'sales_quotation',
        relatedId: q.id,
      });
      await db.exec("UPDATE sales_quotations SET status = 'sent', sent_approval_id = $2, sent_channel = $3, sent_to = $4, sent_at = now() WHERE id = $1", [q.id, approval.id, payload.channel, payload.to]);
      if (q.deal_id) {
        await db.insert('sales_deal_activities', { deal_id: q.deal_id, kind: 'system', note: `Quotation ${q.quote_no} sent by ${payload.channel} (approved)` });
        await db.exec('UPDATE sales_deals SET last_activity_at = now() WHERE id = $1', [q.deal_id]);
      }
      return { messageId, quotationId: q.id, quoteNo: q.quote_no, channel: payload.channel, to: payload.to };
    },
    verify: ({ db, approval }) => verifyOutboundMessages(db, approval.id, 1),
  } satisfies ActionHandler<z.infer<typeof sendQuotationPayload>>,
  {
    type: 'sales.change_price',
    department: 'sales',
    title: 'Change a product price',
    description: 'Change the selling price (and optionally the tax rate) of a product in the price list.',
    riskLevel: 'medium',
    payload: changePricePayload,
    async execute({ db, approval, payload }) {
      const p = await db.maybeOne<any>('SELECT * FROM sales_products WHERE id = $1 FOR UPDATE', [payload.productId]);
      if (!p) throw new Error('The product no longer exists');
      const newTax = payload.newTaxRate ?? p.tax_rate;
      const change = await db.insert<any>('sales_price_changes', { approval_id: approval.id, product_id: p.id, old_price: p.unit_price, new_price: round2(payload.newPrice), old_tax_rate: p.tax_rate, new_tax_rate: newTax, reason: payload.reason });
      await db.exec('UPDATE sales_products SET unit_price = $2, tax_rate = $3, price_approval_id = $4 WHERE id = $1', [p.id, round2(payload.newPrice), newTax, approval.id]);
      return { priceChangeId: change.id, productId: p.id, product: p.name, oldPrice: p.unit_price, newPrice: round2(payload.newPrice) };
    },
    async verify({ db, payload }) {
      const row = await db.maybeOne<{ unit_price: number }>('SELECT unit_price FROM sales_products WHERE id = $1', [payload.productId]);
      const ok = row?.unit_price === round2(payload.newPrice);
      return { verified: ok, details: ok ? `The price list now shows ${row!.unit_price}.` : 'The price list does not show the approved price.' };
    },
  } satisfies ActionHandler<z.infer<typeof changePricePayload>>,
  {
    type: 'sales.approve_discount',
    department: 'sales',
    title: 'Give a discount above the threshold',
    description: 'Apply a discount higher than the company discount threshold to one quotation.',
    riskLevel: 'medium',
    payload: discountPayload,
    amountOf: (p) => p.discountAmount ?? null,
    async execute({ db, approval, payload }) {
      const q = await db.maybeOne<any>('SELECT * FROM sales_quotations WHERE id = $1 FOR UPDATE', [payload.quotationId]);
      if (!q) throw new Error('The quotation no longer exists');
      if (q.status !== 'draft') throw new Error(`Quotation ${q.quote_no} is already ${q.status}; a discount can only be applied to a draft`);
      const totals = quoteTotals(q.items as QuoteItem[], payload.discountPct);
      await db.exec('UPDATE sales_quotations SET discount_pct = $2, discount_amount = $3, tax_amount = $4, total = $5, subtotal = $6, discount_approval_id = $7 WHERE id = $1', [
        q.id,
        payload.discountPct,
        totals.discount_amount,
        totals.tax_amount,
        totals.total,
        totals.subtotal,
        approval.id,
      ]);
      return { quotationId: q.id, quoteNo: q.quote_no, discountPct: payload.discountPct, discountAmount: totals.discount_amount, newTotal: totals.total };
    },
    async verify({ db, payload }) {
      const row = await db.maybeOne<{ discount_pct: number }>('SELECT discount_pct FROM sales_quotations WHERE id = $1', [payload.quotationId]);
      const ok = row?.discount_pct === payload.discountPct;
      return { verified: ok, details: ok ? `The quotation carries the approved ${payload.discountPct}% discount.` : 'The quotation does not carry the approved discount.' };
    },
  } satisfies ActionHandler<z.infer<typeof discountPayload>>,
  {
    type: 'sales.change_discount_policy',
    department: 'sales',
    title: 'Change the discount approval threshold',
    description: 'Change the discount percentage above which every discount needs Founder approval.',
    riskLevel: 'high',
    payload: policyPayload,
    async execute({ db, approval, payload }) {
      const before = await getSettings(db);
      await db.exec(
        `INSERT INTO sales_settings (company_id, discount_threshold_pct, policy_approval_id) VALUES ($1, $2, $3)
         ON CONFLICT (company_id) DO UPDATE SET discount_threshold_pct = EXCLUDED.discount_threshold_pct, policy_approval_id = EXCLUDED.policy_approval_id`,
        [db.companyId, payload.thresholdPct, approval.id],
      );
      return { previousThresholdPct: before.discountThresholdPct, thresholdPct: payload.thresholdPct };
    },
    async verify({ db, payload }) {
      const now = await getSettings(db);
      return { verified: now.discountThresholdPct === payload.thresholdPct, details: `Discounts above ${now.discountThresholdPct}% now need Founder approval.` };
    },
  } satisfies ActionHandler<z.infer<typeof policyPayload>>,
  {
    type: 'sales.assign_deal',
    department: 'sales',
    title: 'Assign a deal to a team member',
    description: 'Make another person responsible for a deal (assigning work to someone needs approval; taking a deal yourself does not).',
    riskLevel: 'low',
    payload: assignPayload,
    async execute({ db, payload }) {
      const user = await db.maybeOne<any>("SELECT id, name FROM users WHERE id = $1 AND status = 'active'", [payload.ownerId]);
      if (!user) throw new Error('That team member does not exist or is disabled');
      const deal = await db.maybeOne<any>('UPDATE sales_deals SET owner_id = $2 WHERE id = $1 RETURNING id, title', [payload.dealId, user.id]);
      if (!deal) throw new Error('The deal no longer exists');
      await db.insert('sales_deal_activities', { deal_id: deal.id, kind: 'system', note: `Deal assigned to ${user.name} (approved)` });
      return { dealId: deal.id, ownerId: user.id, ownerName: user.name };
    },
    async verify({ db, payload }) {
      const row = await db.maybeOne('SELECT 1 FROM sales_deals WHERE id = $1 AND owner_id = $2', [payload.dealId, payload.ownerId]);
      return { verified: Boolean(row), details: row ? 'The deal shows the new owner.' : 'The deal does not show the new owner.' };
    },
  } satisfies ActionHandler<z.infer<typeof assignPayload>>,
];

// ------------------------------------------------------------ rule intents ------------------------------------------------------------

const SALES_WORDS = ['sales', ' sale ', ' sell ', ' sold ', 'selling', 'விற்பனை', 'விற்ற', 'விற்கப்'];

export const intents: RuleIntent[] = [
  {
    id: 'sales.today',
    department: 'sales',
    description: "Today's recorded sales compared with yesterday, last week and the 7-day average",
    examples: ["What are today's sales?", 'How much did we sell today?', 'இன்றைய விற்பனை எவ்வளவு?'],
    match: [SALES_WORDS, ['today', 'இன்று', 'இன்றைய', 'இன்னைக்கு']],
    async handle(ctx) {
      const d = (await ctx.callTool<any>('sales.get_daily_comparison')).data;
      const ta = ctx.lang === 'ta';
      if (!d.anySalesRecorded) {
        return {
          answer: ta
            ? 'இதுவரை விற்பனை எதுவும் பதிவு செய்யப்படவில்லை; அதனால் இன்றைய விற்பனையைக் கூற முடியாது. Sales → Daily sales entry பகுதியில் பதிவு செய்யுங்கள் அல்லது CSV இறக்குமதி செய்யுங்கள்.'
            : `No sales are recorded yet, so I cannot tell you today's sales and I will not guess. Record them in Sales → Daily sales entry, or import a CSV.`,
        };
      }
      const m = (n: number) => money(n, ctx.company);
      const head =
        d.todayCount === 0
          ? ta
            ? `இன்றைக்கு (${d.date}) இன்னும் விற்பனை எதுவும் பதிவாகவில்லை.`
            : `No sales are recorded for today (${d.date}) yet.`
          : ta
            ? `இன்றைய பதிவான விற்பனை (${d.date}): ${m(d.today)} — ${d.todayCount} பில்.`
            : `Today's recorded sales (${d.date}): ${m(d.today)} from ${d.todayCount} bill(s).`;
      const lines = ta
        ? [
            `• நேற்று: ${m(d.yesterday)} (${signed(d.vsYesterdayPct)})`,
            `• கடந்த வாரம் இதே கிழமை: ${m(d.sameWeekdayLastWeek)} (${signed(d.vsLastWeekPct)})`,
            `• முந்தைய 7 நாள் சராசரி: ${m(d.sevenDayAverage)}/நாள் (${signed(d.vsAveragePct)}) — 7 நாட்களில் ${d.sevenDayRecordedDays} நாட்களுக்கு மட்டுமே பதிவு உள்ளது`,
          ]
        : [
            `• Yesterday: ${m(d.yesterday)} (${signed(d.vsYesterdayPct)})`,
            `• Same weekday last week: ${m(d.sameWeekdayLastWeek)} (${signed(d.vsLastWeekPct)})`,
            `• Average of the previous 7 days: ${m(d.sevenDayAverage)}/day (${signed(d.vsAveragePct)}) — ${d.sevenDayRecordedDays} of those 7 days have recorded sales`,
          ];
      return { answer: `${head}\n${lines.join('\n')}` };
    },
  },
  {
    id: 'sales.why_decrease',
    department: 'sales',
    description: 'Measured breakdown of a fall in sales (bills, bill value, channel, product) with explicit data gaps',
    examples: ['Why did sales decrease?', 'Why are sales down this month?', 'விற்பனை ஏன் குறைந்தது?'],
    match: [SALES_WORDS, ['decrease', 'decline', 'drop', ' down ', ' fell ', 'fall', 'falling', 'lower', ' less ', 'reduced', 'குறை', 'சரிவு', 'வீழ்ச்சி']],
    boost: ['why', 'ஏன்'],
    async handle(ctx) {
      const t = ` ${ctx.text.toLowerCase()} `;
      const period = /month|மாத/.test(t) ? 'month' : /today|yesterday|இன்று|இன்றைய|நேற்று/.test(t) ? 'day' : 'week';
      const res = await ctx.callTool<any>('sales.analyze_sales_change', { period });
      const d = res.data;
      const ta = ctx.lang === 'ta';
      const m = (n: number) => money(n, ctx.company);
      if (d.current.count + d.previous.count === 0) {
        return {
          answer: ta
            ? 'ஒப்பிடுவதற்கான காலத்தில் விற்பனை எதுவும் பதிவாகவில்லை; அதனால் விற்பனை குறைந்ததா என்று கூற முடியாது. Sales → Daily sales entry பகுதியில் தினசரி விற்பனையைப் பதிவு செய்யுங்கள்.'
            : `No sales are recorded for ${d.previous.from} to ${d.current.to}, so I cannot say whether sales decreased and I will not guess. Record daily sales in Sales → Daily sales entry.`,
        };
      }
      const gaps = `${ta ? 'என்னிடம் இல்லாத தரவு' : 'What I cannot tell from the records'}:\n${(d.dataGaps as string[]).map((g) => `• ${g}`).join('\n')}`;
      if (d.previous.count === 0 || d.change >= 0) {
        const head =
          d.previous.count === 0
            ? ta
              ? `ஒப்பீட்டுக் காலத்தில் (${d.previous.from} – ${d.previous.to}) விற்பனை பதிவு இல்லை; ${d.label}: ${m(d.current.total)}.`
              : `There are no recorded sales for ${d.previousLabel} (${d.previous.from} to ${d.previous.to}) to compare with; ${d.label}: ${m(d.current.total)}.`
            : ta
              ? `பதிவுகளின்படி விற்பனை குறையவில்லை: ${d.label} ${m(d.current.total)}, ${d.previousLabel} ${m(d.previous.total)} (${signed(d.changePct)}).`
              : `The records do not show a decrease: ${d.label} ${m(d.current.total)} vs ${m(d.previous.total)} ${d.previousLabel} (${signed(d.changePct)}).`;
        return { answer: `${head}\n\n${gaps}` };
      }
      const head = ta
        ? `பதிவான விற்பனை ${m(-d.change)} குறைந்துள்ளது (${signed(d.changePct)}): ${d.label} ${m(d.current.total)}, ${d.previousLabel} ${m(d.previous.total)}.`
        : `Recorded sales fell by ${m(-d.change)} (${signed(d.changePct)}): ${m(d.current.total)} ${d.label} vs ${m(d.previous.total)} ${d.previousLabel}.`;
      const dim: Record<string, string> = ta ? { orders: 'பில் எண்ணிக்கை', order_value: 'சராசரி பில் மதிப்பு', channel: 'சேனல்', product: 'பொருள்' } : { orders: 'Bills', order_value: 'Bill value', channel: 'Channel', product: 'Product' };
      const parts = [
        head,
        `${ta ? 'அளவிடப்பட்ட பிரிப்பு' : 'Measured breakdown'}:\n• ${ta ? 'பில் எண்ணிக்கை' : 'Number of bills'}: ${d.previous.count} → ${d.current.count} (${ta ? 'விளைவு' : 'effect'} ${m(d.effects.orderCount)})\n• ${ta ? 'சராசரி பில் மதிப்பு' : 'Average bill value'}: ${m(d.previous.averageOrderValue)} → ${m(d.current.averageOrderValue)} (${ta ? 'விளைவு' : 'effect'} ${m(d.effects.averageOrderValue)})`,
        `${ta ? 'மிகப்பெரிய எதிர்மறைப் பங்களிப்புகள்' : 'Largest negative contributors'}:\n${(d.largestNegative as any[]).slice(0, 5).map((c) => `• ${dim[c.dimension]}: ${c.name} ${m(c.change)}`).join('\n')}`,
        gaps,
      ];
      const worstChannel = (d.byChannel as any[]).find((c) => c.change < 0);
      return {
        answer: parts.join('\n\n'),
        recommendations: worstChannel ? [`Look first at the "${worstChannel.name}" channel: it accounts for ${m(worstChannel.change)} of the change.`] : [],
      };
    },
  },
  {
    id: 'sales.top_products',
    department: 'sales',
    description: 'Best-selling products by recorded revenue',
    examples: ['What are our top selling products?', 'Which products sell best?', 'அதிகம் விற்பனையாகும் பொருட்கள் எவை?'],
    match: [
      [' top ', 'top-', 'best sell', 'best-sell', ' best ', 'most sold', 'highest sell', 'அதிகம்', 'சிறந்த', 'முன்னணி'],
      ['product', ' item', 'selling', 'seller', 'பொருட்கள்', 'பொருள்', 'தயாரிப்பு'],
    ],
    async handle(ctx) {
      const d = (await ctx.callTool<any>('sales.get_top_products', { days: 30, limit: 5 })).data;
      const ta = ctx.lang === 'ta';
      if (d.products.length === 0) {
        return {
          answer: ta
            ? 'கடந்த 30 நாட்களில் பொருள் வாரியான விற்பனை எதுவும் பதிவாகவில்லை; அதனால் அதிகம் விற்கும் பொருட்களைக் கூற முடியாது. விற்பனையைப் பொருட்களுடன் பதிவு செய்யுங்கள் (Sales → Recorded sales).'
            : 'No product-level sales are recorded for the last 30 days, so I cannot rank products and I will not guess. Record sales with line items in Sales → Recorded sales.',
        };
      }
      const lines = (d.products as any[]).map((p, i) => `${i + 1}. ${p.name} — ${money(p.revenue, ctx.company)} (${p.qty} ${ta ? 'அலகுகள்' : 'units'}, ${p.orders} ${ta ? 'பில்' : 'bill(s)'})`);
      const head = ta ? `கடந்த 30 நாட்களில் அதிகம் விற்பனையான பொருட்கள் (${d.from} – ${d.to}), பதிவான வருவாய் அடிப்படையில்:` : `Top selling products in the last 30 days (${d.from} to ${d.to}), by recorded revenue:`;
      return { answer: `${head}\n${lines.join('\n')}` };
    },
  },
  {
    id: 'sales.pipeline',
    department: 'sales',
    description: 'Open deals by stage, pipeline value, win rate and stalled deals',
    examples: ['How is the sales pipeline?', 'Which deals are stuck?', 'விற்பனை பைப்லைன் எப்படி உள்ளது?'],
    match: [['pipeline', ' deals ', ' deal ', 'win rate', 'பைப்லைன்', 'டீல்', 'ஒப்பந்த வாய்ப்பு']],
    async handle(ctx) {
      const d = (await ctx.callTool<any>('sales.get_pipeline')).data;
      const ta = ctx.lang === 'ta';
      if (d.totalDeals === 0) {
        return { answer: ta ? 'டீல்கள் எதுவும் பதிவாகவில்லை; அதனால் பைப்லைன் நிலையைக் கூற முடியாது. Sales → Deals pipeline பகுதியில் சேர்க்கவும்.' : 'No deals are recorded, so there is no pipeline to report. Add deals in Sales → Deals pipeline.' };
      }
      const m = (n: number) => money(n, ctx.company);
      const head = ta ? `விற்பனை பைப்லைன்: ${d.openCount} திறந்த டீல்கள், மொத்த மதிப்பு ${m(d.openValue)}.` : `Sales pipeline: ${d.openCount} open deal(s) worth ${m(d.openValue)}.`;
      const stages = (d.byStage as any[]).map((s) => `• ${s.label}: ${s.count} (${m(s.value)})`).join('\n');
      const win =
        d.winRatePct === null
          ? ta
            ? 'கடந்த 90 நாட்களில் எந்த டீலும் முடிக்கப்படவில்லை; வெற்றி விகிதம் கணக்கிட முடியாது.'
            : 'No deal was closed in the last 90 days, so a win rate cannot be calculated.'
          : ta
            ? `வெற்றி விகிதம் (கடந்த 90 நாட்கள்): ${d.winRatePct}% — ${d.closed90d.won} வெற்றி, ${d.closed90d.lost} இழப்பு.`
            : `Win rate (deals closed in the last 90 days): ${d.winRatePct}% — ${d.closed90d.won} won, ${d.closed90d.lost} lost.`;
      const stale = (d.stale as any[]).length
        ? `${ta ? `${STALE_DEAL_DAYS} நாட்களாக எந்தச் செயல்பாடும் இல்லாத டீல்கள்` : `No activity for ${STALE_DEAL_DAYS}+ days`}:\n${(d.stale as any[]).slice(0, 5).map((s) => `• ${s.title} (${s.customer_name}, ${STAGE_LABEL[s.stage as DealStage]}, ${m(s.value)}) — ${s.days_inactive} ${ta ? 'நாட்கள்' : 'days'}`).join('\n')}`
        : '';
      return { answer: [head, stages, win, stale].filter(Boolean).join('\n'), recommendations: (d.stale as any[]).slice(0, 3).map((s) => `Follow up on "${s.title}" (${s.days_inactive} days without activity).`) };
    },
  },
  {
    id: 'sales.target',
    department: 'sales',
    description: "Progress against this month's sales target with a labelled month-end estimate",
    examples: ['Are we on track for the sales target?', 'இந்த மாத விற்பனை இலக்கு நிலை என்ன?'],
    match: [['target', 'quota', 'இலக்கு'], [...SALES_WORDS, 'month', 'on track', 'மாத']],
    async handle(ctx) {
      const d = (await ctx.callTool<any>('sales.get_target_attainment')).data;
      const ta = ctx.lang === 'ta';
      const m = (n: number) => money(n, ctx.company);
      if (!d.target) {
        return {
          answer: ta
            ? `${d.month} மாதத்திற்கு விற்பனை இலக்கு நிர்ணயிக்கப்படவில்லை. இதுவரை பதிவான விற்பனை: ${m(d.achieved)}. Sales → Targets பகுதியில் இலக்கை அமைக்கவும்.`
            : `No sales target is set for ${d.month}. Recorded sales so far this month: ${m(d.achieved)}. Set a target in Sales → Targets.`,
        };
      }
      return {
        answer: ta
          ? `${d.month} இலக்கு ${m(d.target)}; இதுவரை பதிவான விற்பனை ${m(d.achieved)} (${d.attainmentPct}%), ${d.daysInMonth} நாட்களில் ${d.daysElapsed} நாட்கள் கடந்துள்ளன.\nமதிப்பீடு (பதிவு அல்ல): இதே வேகத்தில் மாத இறுதியில் சுமார் ${m(d.projected)} (${d.projectedPct}%).${d.requiredPerDay !== null ? `\nஇலக்கை அடைய மீதமுள்ள நாட்களில் தினமும் ${m(d.requiredPerDay)} தேவை.` : ''}`
          : `Target for ${d.month}: ${m(d.target)}. Recorded sales so far: ${m(d.achieved)} (${d.attainmentPct}%) with ${d.daysElapsed} of ${d.daysInMonth} days gone.\nEstimate (not a record): at the month-to-date daily rate the month would end near ${m(d.projected)} (${d.projectedPct}% of target).${d.requiredPerDay !== null ? `\nTo reach the target you need ${m(d.requiredPerDay)} per remaining day.` : ''}`,
      };
    },
  },
];

// ------------------------------------------------------------ analyzers ------------------------------------------------------------

const weekKey = (today: string) => addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));

export const analyzers: Analyzer[] = [
  {
    id: 'sales.week_over_week_drop',
    department: 'sales',
    description: 'Flags when recorded sales of the last 7 complete days are more than 20% below the 7 days before, with the measured breakdown.',
    async run({ db, company }) {
      const p = resolvePeriods('last7_complete', company.today);
      const d = await analyzeChange(db, p.current, p.previous);
      if (d.previous.total <= 0 || d.previous.daysWithSales < 3 || d.changePct === null || d.changePct > -20) return [];
      const m = (n: number) => money(n, company);
      const top = d.largestNegative.slice(0, 3).map((c) => `${c.dimension === 'channel' ? 'channel ' : c.dimension === 'product' ? 'product ' : ''}${c.name} (${m(c.change)})`);
      return [
        {
          kind: 'sales_drop',
          severity: d.changePct <= -40 ? 'critical' : 'warning',
          title: `Recorded sales are down ${Math.abs(d.changePct)}% week over week`,
          detail: `${p.current.from} to ${p.current.to}: ${m(d.current.total)} from ${d.current.count} bill(s) (${d.current.daysWithSales} day(s) with sales). Previous 7 days: ${m(d.previous.total)} from ${d.previous.count} bill(s). Largest negative contributors: ${top.join('; ') || 'none identified'}. The records show what changed, not why.`,
          recommendation: d.current.daysWithSales < d.previous.daysWithSales ? 'First confirm every day of the last week is recorded in Sales → Daily sales entry, then review the weakest channel.' : 'Ask "Why did sales decrease?" for the full breakdown and review the weakest channel and products.',
          evidence: [ordersRef(p.current.from, p.current.to), ordersRef(p.previous.from, p.previous.to), { kind: 'calculation', label: 'Week-over-week change of recorded sales', verified: true }],
          dedupeKey: `sales-wow-drop:${p.current.to}`,
        },
      ];
    },
  },
  {
    id: 'sales.target_shortfall',
    department: 'sales',
    description: 'Projects month-end sales from the month-to-date rate and warns when the projection is below 90% of the target (labelled estimate).',
    async run({ db, company }) {
      const d = await targetAttainment(db, company.today);
      if (!d.target || d.daysElapsed < 5 || d.daysWithSales < 3 || d.projectedPct === null || d.projectedPct >= 90) return [];
      const m = (n: number) => money(n, company);
      return [
        {
          kind: 'target_shortfall',
          severity: d.projectedPct < 60 ? 'critical' : 'warning',
          title: `Estimate: ${d.month} sales are heading for ${d.projectedPct}% of the target`,
          detail: `Target ${m(d.target)}. Recorded so far: ${m(d.achieved)} (${d.attainmentPct}%) after ${d.daysElapsed} of ${d.daysInMonth} days. ESTIMATE: continuing at the month-to-date daily rate gives about ${m(d.projected)} by month end, a shortfall of about ${m(d.projectedShortfall ?? 0)}. This is a straight-line projection, not a forecast of demand.`,
          recommendation: d.requiredPerDay !== null ? `Reaching the target needs ${m(d.requiredPerDay)} per remaining day. Review the pipeline and the weakest channel.` : 'Review the pipeline and the weakest channel.',
          evidence: [
            ordersRef(`${d.month}-01`, company.today),
            { kind: 'record', label: `Sales target ${d.month}`, ref: `sales_targets:${d.month}`, verified: true },
            { kind: 'calculation', label: 'Straight-line month-end projection (estimate)', verified: false, confidence: d.daysElapsed >= 10 ? 'medium' : 'low' },
          ],
          dedupeKey: `sales-target-shortfall:${d.month}:${weekKey(company.today)}`,
        },
      ];
    },
  },
  {
    id: 'sales.stale_deals',
    department: 'sales',
    description: `Lists open deals with no recorded activity for ${STALE_DEAL_DAYS} days.`,
    async run({ db, company }) {
      const d = await pipelineSummary(db);
      if (d.stale.length === 0) return [];
      const value = round2(d.stale.reduce((n: number, s: any) => n + s.value, 0));
      return [
        {
          kind: 'stale_deals',
          severity: 'warning',
          title: `${d.stale.length} open deal(s) have had no activity for ${STALE_DEAL_DAYS}+ days`,
          detail: `Together worth ${money(value, company)}. Longest idle: ${d.stale.slice(0, 5).map((s: any) => `"${s.title}" (${s.customer_name}, ${s.days_inactive} days)`).join('; ')}.`,
          recommendation: 'Log the latest contact or next step on each deal, or mark it lost with the reason.',
          evidence: [{ kind: 'record', label: `Open deals idle for ${STALE_DEAL_DAYS}+ days`, ref: `sales_deals:${d.stale.map((s: any) => s.id).join(',')}`, verified: true }],
          dedupeKey: `sales-stale-deals:${weekKey(company.today)}`,
        },
      ];
    },
  },
];

// ------------------------------------------------------------ orchestration requests ------------------------------------------------------------

const recordSalePayload = z.object({
  amount: z.number().nonnegative(),
  date: isoDate.optional(),
  channel: z.string().min(1).max(40),
  customerName: z.string().max(200).optional(),
  items: z.array(z.object({ name: z.string().min(1).max(200), qty: z.number().positive(), unitPrice: z.number().nonnegative() })).max(200).optional(),
  taxAmount: z.number().nonnegative().optional(),
  sourceType: z.string().min(1).max(60),
  sourceId: z.union([z.string().min(1).max(200), z.number()]).transform(String),
});
const summaryPayload = z.object({ from: isoDate.optional(), to: isoDate.optional() });
const createDealPayload = z.object({
  title: z.string().min(1).max(200),
  customerName: z.string().min(1).max(200),
  value: z.number().nonnegative().optional(),
  sourceType: z.string().min(1).max(60),
  sourceId: z.union([z.string().min(1).max(200), z.number()]).transform(String),
});

export const requests: Record<string, RequestHandler> = {
  /** Another department reports a sale that happened (e.g. an online order). Posts the income to Finance. */
  record_sale: async ({ db, company, from, payload }) => {
    const p = recordSalePayload.parse(payload);
    const { order, duplicate } = await recordSale(db, company, { kind: 'agent', agentId: from }, { ...p, customerName: p.customerName });
    return { response: { saleId: order.id, duplicate }, evidence: [{ kind: 'record', label: `Sale ${order.order_no}`, ref: `sales_orders:${order.id}`, verified: true }] };
  },
  sales_summary: async ({ db, company, payload }) => {
    const p = summaryPayload.parse(payload);
    const to = p.to ?? company.today;
    const from = p.from ?? startOfMonth(to);
    return { response: await salesSummary(db, from, to), evidence: [ordersRef(from, to)] };
  },
  create_deal: async ({ db, from, payload }) => {
    const p = createDealPayload.parse(payload);
    const { deal, duplicate } = await createDeal(db, { kind: 'agent', agentId: from }, p);
    return { response: { dealId: deal.id, duplicate }, evidence: [{ kind: 'record', label: `Deal: ${deal.title}`, ref: `sales_deals:${deal.id}`, verified: true }] };
  },
};

// ------------------------------------------------------------ snapshot ------------------------------------------------------------

export const snapshot: SnapshotProvider = async (db, company) => {
  if (!(await hasSales(db))) {
    const deals = await pipelineSummary(db);
    return {
      department: 'sales',
      metrics: deals.totalDeals ? [{ key: 'pipeline_value', label: 'Open pipeline value', value: deals.openValue, unit: company.currency, verified: true }] : [],
      highlights: [],
      dataGaps: [NO_SALES_GAP],
      evidence: deals.totalDeals ? [{ kind: 'record', label: 'Deals pipeline', ref: 'sales_deals', verified: true }] : [],
    };
  }
  const day = await dailyComparison(db, company.today);
  const target = await targetAttainment(db, company.today);
  const deals = await pipelineSummary(db);
  const metrics: Awaited<ReturnType<SnapshotProvider>>['metrics'] = [
    { key: 'sales_today', label: 'Sales today', value: day.today, unit: company.currency, changePct: day.vsYesterdayPct, verified: true },
    { key: 'sales_month', label: 'Sales this month', value: target.achieved, unit: company.currency, verified: true },
    { key: 'sales_7d_avg', label: 'Average of previous 7 days', value: day.sevenDayAverage, unit: `${company.currency}/day`, verified: true },
  ];
  if (target.target) metrics.push({ key: 'target_attainment', label: `Target attainment ${target.month}`, value: target.attainmentPct ?? 0, unit: '%', verified: true });
  if (deals.totalDeals) metrics.push({ key: 'pipeline_value', label: 'Open pipeline value', value: deals.openValue, unit: company.currency, verified: true });
  const highlights: string[] = [];
  if (day.todayCount === 0) highlights.push('No sales are recorded for today yet.');
  else if (day.vsYesterdayPct !== null) highlights.push(`Today's recorded sales are ${signed(day.vsYesterdayPct)} against yesterday.`);
  if (deals.stale.length) highlights.push(`${deals.stale.length} open deal(s) have had no activity for ${STALE_DEAL_DAYS}+ days.`);
  const gaps: string[] = [];
  if (!target.target) gaps.push(`No sales target is set for ${target.month}. Set one in Sales → Targets.`);
  return { department: 'sales', metrics, highlights, dataGaps: gaps, evidence: [ordersRef(addDays(company.today, -7), company.today), ordersRef(`${target.month}-01`, company.today)] };
};
