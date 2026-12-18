import { z } from 'zod';
import { DEPARTMENTS, DEPARTMENT_IDS, formatMoney, type DepartmentId } from '@transfinity/shared';
import { listApprovals, queueOutboundMessage, verifyOutboundMessages, type ActionHandler } from '@transfinity/approval-engine';
import { remember, searchMemory } from '@transfinity/company-memory';
import { collectSnapshots, listRequestTypes, requestDepartment, runAnalyzers, type AgentTool, type Analyzer, type RuleIntent } from '@transfinity/ai-core';
import { briefingText, generateBriefing } from './briefing';

const deptName = (id: string) => DEPARTMENTS.find((d) => d.id === id)?.short ?? id;

// ------------------------------------------------------------ tools ------------------------------------------------------------

export const tools: AgentTool[] = [
  {
    name: 'ceo.get_business_snapshot',
    department: 'ceo',
    kind: 'read',
    description: "Current metrics, highlights and data gaps from every department (sales, profit, tasks, leads, stock...). Use this first for any 'how are we doing' question.",
    input: z.object({ departments: z.array(z.enum(DEPARTMENT_IDS as [DepartmentId, ...DepartmentId[]])).optional() }),
    async run(ctx, input) {
      const snaps = await collectSnapshots(ctx.db, ctx.company, input.departments);
      return {
        data: snaps,
        summary: `${snaps.reduce((n, s) => n + s.metrics.length, 0)} metrics from ${snaps.length} departments`,
        evidence: snaps.flatMap((s) => s.evidence),
        dataGaps: [...new Set(snaps.flatMap((s) => s.dataGaps))],
      };
    },
  },
  {
    name: 'ceo.get_pending_approvals',
    department: 'ceo',
    kind: 'read',
    description: 'Requests currently waiting for the Founder to approve or reject.',
    input: z.object({}),
    async run(ctx) {
      const pending = await listApprovals(ctx.db, { status: 'pending', limit: 50 });
      return {
        data: pending.map((a) => ({ id: a.id, title: a.title, department: a.department, actionType: a.actionType, costEstimate: a.costEstimate, riskLevel: a.riskLevel, createdAt: a.createdAt })),
        summary: `${pending.length} pending approval(s)`,
        evidence: [{ kind: 'record', label: 'Approval Center', ref: 'approvals:status=pending', verified: true }],
      };
    },
  },
  {
    name: 'ceo.search_company_memory',
    department: 'ceo',
    kind: 'read',
    description: 'Search this company\'s private memory: profile, Founder rules, past decisions, strategies, outcomes and uploaded documents.',
    input: z.object({ query: z.string().min(2), limit: z.number().int().min(1).max(15).optional() }),
    async run(ctx, input) {
      const items = await searchMemory(ctx.db, input.query, { limit: input.limit ?? 6 });
      return {
        data: items.map((i) => ({ id: i.id, kind: i.kind, title: i.title, content: i.content.slice(0, 1200), createdAt: i.createdAt })),
        summary: `${items.length} memory item(s) matched`,
        evidence: items.map((i) => ({ kind: 'memory' as const, label: i.title, ref: `memory:${i.id}`, verified: i.sourceType !== 'agent' })),
        dataGaps: items.length ? [] : [`Nothing in company memory matches "${input.query}". Add it in Company Memory or upload the document.`],
      };
    },
  },
  {
    name: 'ceo.get_recent_insights',
    department: 'ceo',
    kind: 'read',
    description: 'Findings produced by the department analyzers (losses, low stock, overdue tasks, stale leads...).',
    input: z.object({ status: z.enum(['new', 'acknowledged', 'dismissed', 'actioned']).optional() }),
    async run(ctx, input) {
      const rows = await ctx.db.query('SELECT id, department, severity, title, detail, recommendation, evidence, created_at FROM insights WHERE status = $1 ORDER BY created_at DESC LIMIT 25', [input.status ?? 'new']);
      return { data: rows, summary: `${rows.length} insight(s)`, evidence: rows.flatMap((r: any) => r.evidence ?? []).slice(0, 20) };
    },
  },
  {
    name: 'ceo.ask_department',
    department: 'ceo',
    kind: 'read',
    description: 'Route a read-only question to a department through the orchestration layer (for example finance / budget_check). If the type is not supported the result lists the supported "<department>:<type>" pairs.',
    input: z.object({ department: z.enum(DEPARTMENT_IDS as [DepartmentId, ...DepartmentId[]]), type: z.string(), payload: z.record(z.string(), z.any()).optional(), subject: z.string().optional() }),
    async run(ctx, input) {
      const res = await requestDepartment(ctx.db, { from: 'ceo', to: input.department, type: input.type, payload: input.payload, subject: input.subject, agentRunId: ctx.runId }, ctx.company);
      return {
        data: res.status === 'completed' ? res.response : { status: res.status, error: res.error, supported: listRequestTypes() },
        summary: `${input.department} ${res.status}`,
        evidence: res.evidence,
        dataGaps: res.status === 'completed' ? [] : [res.error ?? 'The department could not answer'],
      };
    },
  },
  {
    name: 'ceo.save_note',
    department: 'ceo',
    kind: 'draft',
    description: 'Save an internal working note to company memory (not a decision, not visible outside the company).',
    input: z.object({ title: z.string().min(3), content: z.string().min(3) }),
    async run(ctx, input) {
      const item = await remember(ctx.db, { kind: 'agent', agentId: 'ceo', runId: ctx.runId }, { kind: 'note', title: input.title, content: input.content, sourceType: 'agent', importance: 2 });
      return { data: { id: item.id }, summary: 'Note saved' };
    },
  },
  {
    name: 'ceo.propose_external_message',
    department: 'ceo',
    kind: 'propose',
    description: 'Ask the Founder to approve sending an email or WhatsApp message to someone outside the company. Nothing is sent until the Founder approves.',
    input: z.object({
      channel: z.enum(['email', 'whatsapp']),
      to: z.string().min(3),
      toName: z.string().optional(),
      subject: z.string().optional(),
      body: z.string().min(5),
      reason: z.string().min(5),
    }),
    async run(ctx, input) {
      const approval = await ctx.propose({
        actionType: 'ceo.send_external_message',
        title: `Send ${input.channel} to ${input.toName ?? input.to}`,
        summary: `${input.reason}\n\nMessage:\n${input.body}`,
        payload: { channel: input.channel, to: input.to, toName: input.toName, subject: input.subject, body: input.body },
        benefits: [input.reason],
        risks: ['The message is sent in the company name and cannot be recalled once delivered.'],
      });
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Approval requested from the Founder', proposals: [approval] };
    },
  },
];

// ------------------------------------------------------------ actions ------------------------------------------------------------

const messagePayload = z.object({
  channel: z.enum(['email', 'whatsapp']),
  to: z.string().min(3),
  toName: z.string().optional(),
  subject: z.string().optional(),
  body: z.string().min(1),
});

const policyPayload = z.object({
  title: z.string().min(3),
  content: z.string().min(3),
  kind: z.enum(['rule', 'policy']),
  replacesMemoryId: z.uuid().optional(),
});

export const actions: ActionHandler[] = [
  {
    type: 'ceo.send_external_message',
    department: 'ceo',
    title: 'Send an external message',
    description: 'Send one email or WhatsApp message to a person outside the company.',
    riskLevel: 'medium',
    payload: messagePayload,
    async execute({ db, approval, payload }) {
      const { messageId } = await queueOutboundMessage(db, approval, { ...payload, relatedType: 'approval', relatedId: approval.id });
      return { messageId, channel: payload.channel, to: payload.to };
    },
    verify: ({ db, approval }) => verifyOutboundMessages(db, approval.id, 1),
  } satisfies ActionHandler<z.infer<typeof messagePayload>>,
  {
    type: 'ceo.change_company_policy',
    department: 'ceo',
    title: 'Add or change a company policy / Founder rule',
    description: 'Record a new binding rule or policy in company memory (optionally replacing an older one). All agents must follow it.',
    riskLevel: 'medium',
    payload: policyPayload,
    async execute({ db, approval, payload }) {
      const item = await remember(db, { kind: 'system', name: 'approval-engine' }, {
        kind: payload.kind,
        title: payload.title,
        content: payload.content,
        sourceType: 'approval',
        sourceRef: approval.id,
        importance: 5,
        confidentiality: 'restricted',
        tags: ['policy'],
      });
      if (payload.replacesMemoryId) await db.exec('UPDATE memory_items SET is_active = false, superseded_by = $2 WHERE id = $1', [payload.replacesMemoryId, item.id]);
      return { memoryId: item.id };
    },
    async verify({ db, result }) {
      const row = await db.maybeOne('SELECT 1 FROM memory_items WHERE id = $1 AND is_active', [result.memoryId]);
      return { verified: Boolean(row), details: row ? 'The policy is active in company memory.' : 'The policy record was not found.' };
    },
  } satisfies ActionHandler<z.infer<typeof policyPayload>>,
];

// ------------------------------------------------------------ rule intents ------------------------------------------------------------

export const intents: RuleIntent[] = [
  {
    id: 'ceo.daily_briefing',
    department: 'ceo',
    description: "Today's business briefing compiled from all departments",
    examples: ['Give me today\'s briefing', 'இன்றைய அறிக்கையைக் கூறு'],
    match: [['briefing', 'daily report', 'daily summary', 'morning report', 'அறிக்கை', 'சுருக்கம்']],
    async handle(ctx) {
      await ctx.callTool('ceo.get_business_snapshot');
      const b = await generateBriefing(ctx.db, ctx.company);
      return { answer: briefingText(b, ctx.lang), recommendations: b.recommendations };
    },
  },
  {
    id: 'ceo.pending_approvals',
    department: 'ceo',
    description: 'What is waiting for the Founder to decide',
    examples: ['What needs my approval?', 'என் அனுமதிக்காக என்ன காத்திருக்கிறது?'],
    match: [['approval', 'approve', 'waiting for me', 'pending request', 'அனுமதி', 'ஒப்புதல்']],
    async handle(ctx) {
      const res = await ctx.callTool<any[]>('ceo.get_pending_approvals');
      const list = res.data;
      if (list.length === 0) return { answer: ctx.lang === 'ta' ? 'உங்கள் அனுமதிக்காக எதுவும் காத்திருக்கவில்லை.' : 'Nothing is waiting for your approval right now.' };
      const lines = list.map((a) => `• ${a.title} (${deptName(a.department)}${a.costEstimate ? `, est. ${formatMoney(a.costEstimate, ctx.company.currency)}` : ''})`);
      return {
        answer: ctx.lang === 'ta' ? `${list.length} கோரிக்கை(கள்) உங்கள் ஆம்/இல்லை முடிவுக்காகக் காத்திருக்கின்றன:\n${lines.join('\n')}` : `${list.length} request(s) are waiting for your Yes/No:\n${lines.join('\n')}\nNothing will be executed until you decide in the Approval Center.`,
      };
    },
  },
  {
    id: 'ceo.improve_tomorrow',
    department: 'ceo',
    description: 'Data-based suggestions for what to improve next',
    examples: ['What should we improve tomorrow?', 'நாளை எதை மேம்படுத்த வேண்டும்?'],
    match: [['improve', 'improvement', 'do better', 'focus on', 'priorit', 'suggest', 'recommend', 'next step', 'மேம்படுத்த', 'பரிந்துரை', 'முன்னேற்ற']],
    boost: ['tomorrow', 'நாளை'],
    async handle(ctx) {
      await db_analyze(ctx);
      const insights = (await ctx.callTool<any[]>('ceo.get_recent_insights')).data;
      const snap = await ctx.callTool<any[]>('ceo.get_business_snapshot');
      const gaps = snap.dataGaps ?? [];
      const recs = insights.filter((i) => i.recommendation).map((i) => `${deptName(i.department)}: ${i.recommendation} (because: ${i.title})`);
      if (recs.length === 0 && gaps.length === 0) {
        return { answer: ctx.lang === 'ta' ? 'பதிவு செய்யப்பட்ட தரவின் அடிப்படையில் இப்போது அவசரப் பிரச்சினைகள் எதுவும் தெரியவில்லை.' : 'From the recorded data I do not see any urgent problem right now. Keep recording daily sales, expenses and tasks so I can spot trends.' };
      }
      const parts: string[] = [];
      if (recs.length) parts.push((ctx.lang === 'ta' ? 'பதிவான தரவின் அடிப்படையில் பரிந்துரைகள்:' : 'Based on your recorded data, I recommend:') + '\n' + recs.slice(0, 6).map((r, i) => `${i + 1}. ${r}`).join('\n'));
      if (gaps.length) parts.push((ctx.lang === 'ta' ? 'மேலும் சிறந்த ஆலோசனைக்கு இந்தத் தரவு தேவை:' : 'To advise better I still need this data:') + '\n' + gaps.slice(0, 5).map((g) => `• ${g}`).join('\n'));
      return { answer: parts.join('\n\n'), recommendations: recs.slice(0, 6) };
    },
  },
  {
    id: 'ceo.memory_lookup',
    department: 'ceo',
    description: 'Recall decisions, rules and facts from company memory',
    examples: ['What did we decide about discounts?', 'What are my company rules?'],
    match: [['what did we decide', 'did we decide', 'our policy', 'company rule', 'my rule', 'remember', 'what do you know about', 'past decision', 'நினைவ', 'விதி', 'முடிவு செய்த']],
    async handle(ctx) {
      const q = ctx.text.replace(/what did we decide about|what do you know about|do you remember|remember/gi, '').trim() || ctx.text;
      const res = await ctx.callTool<any[]>('ceo.search_company_memory', { query: q, limit: 5 });
      if (res.data.length === 0) return { answer: ctx.lang === 'ta' ? 'இது பற்றி நிறுவன நினைவகத்தில் எதுவும் பதிவாகவில்லை.' : 'I have nothing recorded about that in company memory, so I will not guess.' };
      return { answer: (ctx.lang === 'ta' ? 'நிறுவன நினைவகத்தில் பதிவானவை:' : 'This is what is recorded in company memory:') + '\n' + res.data.map((m) => `• ${m.title} — ${String(m.content).slice(0, 300)}`).join('\n') };
    },
  },
  {
    id: 'ceo.fallback',
    department: 'ceo',
    description: 'Overall business status',
    examples: ['How is the business doing?', 'வணிகம் எப்படி நடக்கிறது?'],
    match: [['how is the business', 'how are we doing', 'overview', 'status', 'summary', 'how is business', 'வணிகம் எப்படி', 'நிலை']],
    async handle(ctx) {
      const snap = await ctx.callTool<any[]>('ceo.get_business_snapshot');
      const lines = snap.data.flatMap((s: any) => s.metrics.slice(0, 3).map((m: any) => `• ${deptName(s.department)} — ${m.label}: ${m.value}${m.unit ? ` ${m.unit}` : ''}${m.verified ? '' : ' (estimate)'}`));
      const pending = (await ctx.callTool<any[]>('ceo.get_pending_approvals')).data.length;
      const head = ctx.lang === 'ta' ? `${ctx.company.name} — தற்போதைய நிலை (${ctx.company.today}):` : `${ctx.company.name} — where things stand (${ctx.company.today}):`;
      const tail = ctx.lang === 'ta' ? `அனுமதிக்காகக் காத்திருப்பவை: ${pending}.` : `Waiting for your approval: ${pending}.`;
      const gaps = snap.dataGaps?.length ? `\n${ctx.lang === 'ta' ? 'கிடைக்காத தரவு' : 'Data I do not have'}:\n${snap.dataGaps.slice(0, 4).map((g) => `• ${g}`).join('\n')}` : '';
      return { answer: `${head}\n${lines.length ? lines.join('\n') : ctx.lang === 'ta' ? '• இன்னும் வணிகப் பதிவுகள் இல்லை.' : '• No business records yet.'}\n${tail}${gaps}` };
    },
  },
];

async function db_analyze(ctx: Parameters<RuleIntent['handle']>[0]): Promise<void> {
  await runAnalyzers(ctx.db).catch(() => undefined);
}

// ------------------------------------------------------------ analyzers ------------------------------------------------------------

export const analyzers: Analyzer[] = [
  {
    id: 'ceo.stale_approvals',
    department: 'ceo',
    description: 'Reminds the Founder about requests that have waited more than two days (they are never auto-approved).',
    async run({ db, company }) {
      const rows = await db.query<any>("SELECT id, title, created_at FROM approvals WHERE status = 'pending' AND created_at < now() - interval '2 days' ORDER BY created_at LIMIT 10");
      if (rows.length === 0) return [];
      return [
        {
          kind: 'stale_approvals',
          severity: 'warning',
          title: `${rows.length} approval request(s) have been waiting more than 2 days`,
          detail: `Oldest: "${rows[0].title}". They stay un-executed until you decide — silence is never treated as approval.`,
          recommendation: 'Open the Approval Center and answer Yes or No.',
          evidence: [{ kind: 'record', label: 'Pending approvals older than 2 days', ref: `approvals:${rows.map((r) => r.id).join(',')}`, verified: true }],
          dedupeKey: `stale-approvals:${company.today}`,
        },
      ];
    },
  },
];
