import { z } from 'zod';
import { addDays, formatMoney, startOfMonth, type DepartmentSnapshot, type EvidenceRef } from '@transfinity/shared';
import type { ActionHandler } from '@transfinity/approval-engine';
import type { AgentTool, Analyzer, CompanyContext, RequestHandler, RuleIntent, SnapshotProvider } from '@transfinity/ai-core';
import type { TenantDb } from '@transfinity/database';
import {
  BASIS_TEXT,
  CHANNELS,
  CHANNEL_KEYWORDS,
  CHANNEL_LABELS,
  MANUAL_PUBLISH_NOTICE,
  MEANINGFUL_SPEND,
  NO_LIVE_API_NOTICE,
  bestCampaign,
  buildBudgetProposal,
  buildLaunchProposal,
  buildPublishProposal,
  buildUtmUrl,
  campaignReport,
  channelReport,
  channelViews,
  createPost,
  detectChannel,
  getCampaignRow,
  getPost,
  listPosts,
  markCampaignPending,
  markPostPending,
  parsePeriod,
  saveUtmLink,
  spendSummary,
  type Channel,
} from './service';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const channelEnum = z.enum(CHANNELS);
const METRICS_GAP = 'No marketing metrics are recorded for this period. Add daily figures in Marketing → Metrics (manual entry) or import a CSV export from the platform. There is no live Instagram/Facebook/Google Ads connection in this build.';
const metricsEvidence = (from: string, to: string, extra = ''): EvidenceRef => ({ kind: 'record', label: `Marketing metric rows ${from} to ${to} (manual entry / CSV import)`, ref: `mkt_metrics:${from}..${to}${extra}`, verified: true });
const period = (today: string, from?: string, to?: string) => ({ from: from ?? addDays(today, -29), to: to ?? today });

// ------------------------------------------------------------ tools ------------------------------------------------------------

export const tools: AgentTool[] = [
  {
    name: 'marketing.get_campaign_performance',
    department: 'marketing',
    kind: 'read',
    description: 'Per-campaign impressions, clicks, leads, spend, revenue, CTR, CPC, CPL, conversion rate, ROAS and ROI for a period (default last 30 days), with the best campaign and the ranking basis. Computed only from manually entered / CSV-imported metric rows.',
    input: z.object({ from: isoDate.optional(), to: isoDate.optional() }),
    async run(ctx, input) {
      const { from, to } = period(ctx.company.today, input.from, input.to);
      const res = await bestCampaign(ctx.db, from, to);
      const withData = res.ranking.length + res.notRanked.length;
      return {
        data: res,
        summary: res.best ? `Best campaign: ${res.best.name} (basis: ${res.basis})` : `${res.campaignsTotal} campaign(s), none with metrics in the period`,
        evidence: withData ? [metricsEvidence(from, to, ':campaign'), { kind: 'calculation', label: `Campaign ranking by ${res.basis ? BASIS_TEXT[res.basis] : 'no basis'}`, verified: true }] : [],
        dataGaps: withData ? [] : [res.campaignsTotal ? `No metrics are recorded for any campaign between ${from} and ${to}. Add them in Marketing → Metrics or import a CSV.` : 'No campaigns exist yet. Create one in Marketing → Campaigns.'],
      };
    },
  },
  {
    name: 'marketing.get_channel_metrics',
    department: 'marketing',
    kind: 'read',
    description: 'Views (impressions), reach and clicks of one channel for a period (default last 7 days) compared with the previous period of equal length. Without a channel: totals per channel. From recorded rows only.',
    input: z.object({ channel: channelEnum.optional(), from: isoDate.optional(), to: isoDate.optional() }),
    async run(ctx, input) {
      const from = input.from ?? addDays(ctx.company.today, -6);
      const to = input.to ?? ctx.company.today;
      if (!input.channel) {
        const rows = await channelReport(ctx.db, from, to);
        return { data: { from, to, channels: rows }, summary: `${rows.length} channel(s) with metrics`, evidence: rows.length ? [metricsEvidence(from, to)] : [], dataGaps: rows.length ? [] : [METRICS_GAP] };
      }
      const v = await channelViews(ctx.db, input.channel, from, to);
      const label = CHANNEL_LABELS[input.channel];
      return {
        data: v,
        summary: `${label}: ${v.impressions} views in ${from}..${to}`,
        evidence: v.metric_rows ? [metricsEvidence(from, to, `:channel=${input.channel}`)] : [],
        dataGaps: v.metric_rows ? [] : [`No ${label} metrics are recorded between ${from} and ${to}. Enter them in Marketing → Metrics or import the platform's CSV export — there is no live ${label} connection.`],
      };
    },
  },
  {
    name: 'marketing.get_marketing_spend',
    department: 'marketing',
    kind: 'read',
    description: 'Marketing spend recorded in metric rows for a period (default this month), by channel and campaign, plus approved budgets of active campaigns.',
    input: z.object({ from: isoDate.optional(), to: isoDate.optional() }),
    async run(ctx, input) {
      const from = input.from ?? startOfMonth(ctx.company.today);
      const to = input.to ?? ctx.company.today;
      const s = await spendSummary(ctx.db, from, to);
      return {
        data: s,
        summary: `Recorded marketing spend ${from}..${to}: ${s.spend}`,
        evidence: s.metric_rows ? [metricsEvidence(from, to, ':spend')] : [],
        dataGaps: s.metric_rows ? [] : [METRICS_GAP],
      };
    },
  },
  {
    name: 'marketing.get_content_calendar',
    department: 'marketing',
    kind: 'read',
    description: 'Posts in the content calendar for the coming days (default 14) with their approval status.',
    input: z.object({ days: z.number().int().min(1).max(90).optional() }),
    async run(ctx, input) {
      const to = addDays(ctx.company.today, input.days ?? 14);
      const rows = await listPosts(ctx.db, { from: ctx.company.today, to });
      return {
        data: rows.map((p: any) => ({ id: p.id, channel: p.channel, title: p.title, scheduledDate: p.scheduled_date, status: p.status, statusLabel: p.status_label, campaign: p.campaign_name })),
        summary: `${rows.length} post(s) scheduled until ${to}`,
        evidence: [{ kind: 'record', label: 'Content calendar', ref: `mkt_posts:${ctx.company.today}..${to}`, verified: true }],
        dataGaps: rows.length ? [] : ['Nothing is scheduled in the content calendar for this period. Add posts in Marketing → Content calendar.'],
      };
    },
  },
  {
    name: 'marketing.draft_post',
    department: 'marketing',
    kind: 'draft',
    description: 'Save a DRAFT post in the content calendar. It is not published and not sent for approval.',
    input: z.object({ channel: channelEnum, content: z.string().min(3).max(5000), title: z.string().max(200).optional(), scheduledDate: isoDate.optional(), campaignId: z.uuid().optional() }),
    async run(ctx, input) {
      const post = await createPost(ctx.db, null, input);
      return { data: { postId: post.id, status: post.status }, summary: 'Draft post saved in the content calendar', evidence: [{ kind: 'record', label: 'Draft post', ref: `mkt_posts:${post.id}`, verified: true }] };
    },
  },
  {
    name: 'marketing.build_utm_link',
    department: 'marketing',
    kind: 'draft',
    description: 'Build a UTM-tagged tracking link for a landing page and store it.',
    input: z.object({ baseUrl: z.string().min(8), source: z.string().min(1), medium: z.string().min(1), campaign: z.string().min(1), term: z.string().optional(), content: z.string().optional(), label: z.string().optional() }),
    async run(ctx, input) {
      const link = await saveUtmLink(ctx.db, null, input);
      return { data: { id: link.id, url: link.full_url }, summary: link.full_url };
    },
  },
  {
    name: 'marketing.propose_campaign_launch',
    department: 'marketing',
    kind: 'propose',
    description: 'Ask the Founder to approve launching (or resuming) a campaign and committing its budget. Includes the Finance budget check or the data gap. Nothing is launched until the Founder approves.',
    input: z.object({ campaignId: z.uuid() }),
    async run(ctx, input) {
      const campaign = await getCampaignRow(ctx.db, input.campaignId);
      const approval = await ctx.propose(await buildLaunchProposal(ctx.db, ctx.company, campaign));
      await markCampaignPending(ctx.db, campaign.id, approval.id);
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Approval requested from the Founder', proposals: [approval] };
    },
  },
  {
    name: 'marketing.propose_budget_change',
    department: 'marketing',
    kind: 'propose',
    description: 'Ask the Founder to approve changing the budget of a launched campaign. Nothing changes until the Founder approves.',
    input: z.object({ campaignId: z.uuid(), newBudget: z.number().nonnegative(), reason: z.string().min(5) }),
    async run(ctx, input) {
      const campaign = await getCampaignRow(ctx.db, input.campaignId);
      const approval = await ctx.propose(await buildBudgetProposal(ctx.db, ctx.company, campaign, input.newBudget, input.reason));
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Approval requested from the Founder', proposals: [approval] };
    },
  },
  {
    name: 'marketing.propose_publish_post',
    department: 'marketing',
    kind: 'propose',
    description: 'Ask the Founder to approve publishing a draft post. After approval a person publishes it manually (no social API is connected).',
    input: z.object({ postId: z.uuid() }),
    async run(ctx, input) {
      const post = await getPost(ctx.db, input.postId);
      const approval = await ctx.propose(buildPublishProposal(post));
      await markPostPending(ctx.db, post.id, approval.id);
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Approval requested from the Founder', proposals: [approval] };
    },
  },
];

// ------------------------------------------------------------ actions ------------------------------------------------------------

const launchPayload = z.object({ campaignId: z.uuid(), name: z.string(), channel: channelEnum, budget: z.number().nonnegative(), resume: z.boolean().optional() });
const budgetPayload = z.object({ campaignId: z.uuid(), previousBudget: z.number().nonnegative(), newBudget: z.number().nonnegative(), reason: z.string().min(1) });
const publishPayload = z.object({ postId: z.uuid(), channel: channelEnum, content: z.string().min(1), scheduledDate: isoDate.nullable().optional() });

async function lockCampaign(db: TenantDb, id: string): Promise<any> {
  const c = await db.maybeOne<any>('SELECT * FROM mkt_campaigns WHERE id = $1 FOR UPDATE', [id]);
  if (!c) throw new Error('The campaign no longer exists');
  return c;
}

export const actions: ActionHandler[] = [
  {
    type: 'marketing.launch_campaign',
    department: 'marketing',
    title: 'Launch a marketing campaign',
    description: 'Mark a campaign active and commit its budget. The campaign itself is started by a person in the ad/social platform (no platform API is connected).',
    riskLevel: 'medium',
    payload: launchPayload,
    amountOf: (p) => p.budget,
    async execute({ db, approval, payload }) {
      const c = await lockCampaign(db, payload.campaignId);
      if (c.status === 'active') throw new Error('The campaign is already active');
      if (c.status === 'completed') throw new Error('A completed campaign cannot be launched again');
      if (c.budget !== payload.budget) throw new Error(`The campaign budget is now ${c.budget}, not the approved ${payload.budget}. Ask for a fresh approval.`);
      await db.exec("UPDATE mkt_campaigns SET status = 'active', pending_from = NULL, pending_approval_id = NULL, last_approval_id = $2, launched_at = COALESCE(launched_at, now()), review_note = NULL WHERE id = $1", [c.id, approval.id]);
      const row = await db.insert('mkt_approved_actions', { approval_id: approval.id, kind: 'launch', campaign_id: c.id, details: { budget: payload.budget, resume: payload.resume ?? false, previousStatus: c.pending_from ?? c.status } });
      return { campaignId: c.id, status: 'active', actionId: row.id, platformLaunch: 'manual', note: 'Marked active in Transfinity. No ad platform is connected — start the campaign in the platform yourself.' };
    },
    async verify({ db, approval, payload }) {
      const row = await db.maybeOne("SELECT 1 FROM mkt_campaigns c JOIN mkt_approved_actions a ON a.campaign_id = c.id AND a.approval_id = $2 WHERE c.id = $1 AND c.status = 'active'", [payload.campaignId, approval.id]);
      return { verified: Boolean(row), details: row ? 'The campaign is active and the launch is in the approved-actions ledger. The platform-side launch is manual and not verified here.' : 'The campaign is not active.' };
    },
  } satisfies ActionHandler<z.infer<typeof launchPayload>>,
  {
    type: 'marketing.change_budget',
    department: 'marketing',
    title: 'Change a campaign budget',
    description: 'Change the committed budget of a launched campaign.',
    riskLevel: 'medium',
    payload: budgetPayload,
    amountOf: (p) => p.newBudget,
    async execute({ db, approval, payload }) {
      const c = await lockCampaign(db, payload.campaignId);
      if (c.budget !== payload.previousBudget) throw new Error(`The budget is now ${c.budget}, not ${payload.previousBudget} as when this was proposed. Ask for a fresh approval.`);
      await db.exec('UPDATE mkt_campaigns SET budget = $2, last_approval_id = $3 WHERE id = $1', [c.id, payload.newBudget, approval.id]);
      const row = await db.insert('mkt_approved_actions', { approval_id: approval.id, kind: 'budget_change', campaign_id: c.id, details: { previousBudget: payload.previousBudget, newBudget: payload.newBudget, reason: payload.reason } });
      return { campaignId: c.id, budget: payload.newBudget, actionId: row.id };
    },
    async verify({ db, payload }) {
      const row = await db.maybeOne<{ budget: number }>('SELECT budget FROM mkt_campaigns WHERE id = $1', [payload.campaignId]);
      const ok = row?.budget === payload.newBudget;
      return { verified: ok, details: ok ? `The campaign budget is now ${payload.newBudget}.` : 'The campaign budget does not match the approved value.' };
    },
  } satisfies ActionHandler<z.infer<typeof budgetPayload>>,
  {
    type: 'marketing.publish_post',
    department: 'marketing',
    title: 'Publish a social media post',
    description: 'Approve a post for publishing. No social API is connected: the post is marked "approved — publish manually" and a person records the public URL afterwards.',
    riskLevel: 'medium',
    payload: publishPayload,
    async execute({ db, approval, payload }) {
      const p = await db.maybeOne<any>('SELECT * FROM mkt_posts WHERE id = $1 FOR UPDATE', [payload.postId]);
      if (!p) throw new Error('The post no longer exists');
      if (!['draft', 'pending_approval'].includes(p.status)) throw new Error(`The post is already ${p.status}`);
      if (p.content !== payload.content || p.channel !== payload.channel) throw new Error('The post text or channel changed after the approval was requested. Ask for a fresh approval.');
      await db.exec("UPDATE mkt_posts SET status = 'approved', approval_id = $2, approved_at = now(), review_note = NULL WHERE id = $1", [p.id, approval.id]);
      const row = await db.insert('mkt_approved_actions', { approval_id: approval.id, kind: 'publish_post', post_id: p.id, campaign_id: p.campaign_id, details: { channel: p.channel, scheduledDate: p.scheduled_date } });
      return { postId: p.id, status: 'approved', publishing: 'manual', actionId: row.id, note: MANUAL_PUBLISH_NOTICE };
    },
    async verify({ db, approval, payload }) {
      const row = await db.maybeOne("SELECT 1 FROM mkt_posts WHERE id = $1 AND approval_id = $2 AND status IN ('approved', 'published')", [payload.postId, approval.id]);
      return { verified: Boolean(row), details: row ? 'The post is approved for manual publishing. It is NOT published yet — nothing was sent to any platform.' : 'The post is not marked approved.' };
    },
  } satisfies ActionHandler<z.infer<typeof publishPayload>>,
];

// ------------------------------------------------------------ rule intents ------------------------------------------------------------

const num = (n: number) => new Intl.NumberFormat('en-IN').format(n);
const pct = (n: number | null) => (n === null ? 'n/a' : `${n}%`);

export const intents: RuleIntent[] = [
  {
    id: 'marketing.best_campaign',
    department: 'marketing',
    description: 'Which marketing campaign performed best, with the ranking basis',
    examples: ['Which campaign performed best?', 'எந்த பிரச்சாரம் சிறப்பாக செயல்பட்டது?'],
    match: [
      ['campaign', 'பிரச்சார', 'விளம்பர'],
      ['best', 'perform', 'top', 'worst', 'சிறப்பாக', 'சிறந்த', 'செயல்பட்ட'],
    ],
    boost: ['marketing', 'மார்க்கெட்டிங்'],
    async handle(ctx) {
      const p = parsePeriod(ctx.text, ctx.company.today, 'last30');
      const res = (await ctx.callTool<Awaited<ReturnType<typeof bestCampaign>>>('marketing.get_campaign_performance', { from: p.from, to: p.to })).data;
      const money = (n: number) => formatMoney(n, ctx.company.currency);
      if (!res.best) {
        const why = res.campaignsTotal === 0 ? { en: 'No campaigns exist yet', ta: 'இதுவரை எந்தப் பிரச்சாரமும் உருவாக்கப்படவில்லை' } : { en: `No campaign metrics are recorded for ${p.label} (${p.from} to ${p.to})`, ta: `${p.labelTa} (${p.from} முதல் ${p.to} வரை) காலத்திற்கு எந்தப் பிரச்சார அளவீடுகளும் பதிவாகவில்லை` };
        return {
          answer:
            ctx.lang === 'ta'
              ? `${why.ta}; எனவே எந்தப் பிரச்சாரம் சிறப்பாகச் செயல்பட்டது என்று என்னால் கூற முடியாது. Marketing → Metrics பகுதியில் தினசரி அளவீடுகளைப் பதிவு செய்யுங்கள் அல்லது CSV இறக்குமதி செய்யுங்கள். (Instagram/Facebook/Google Ads நேரடி இணைப்பு இல்லை.)`
              : `${why.en}, so I cannot say which campaign performed best. Record daily metrics in Marketing → Metrics or import a CSV. (${NO_LIVE_API_NOTICE})`,
        };
      }
      const b = res.best;
      const line = (r: typeof b, i: number) =>
        `${i + 1}. ${r.name} (${CHANNEL_LABELS[r.channel]}) — spend ${money(r.spend)}, revenue ${money(r.revenue)}, leads ${r.leads}, ROI ${pct(r.roi)}, ROAS ${r.roas ?? 'n/a'}, CPL ${r.cpl === null ? 'n/a' : money(r.cpl)}, CTR ${pct(r.ctr)}`;
      const table = res.ranking.slice(0, 6).map(line).join('\n');
      const rest = res.notRanked.length ? `\nNot ranked (missing the figures this basis needs): ${res.notRanked.map((r) => r.name).join(', ')}.` : '';
      const head =
        ctx.lang === 'ta'
          ? `${p.labelTa} (${p.from} முதல் ${p.to} வரை) சிறப்பாகச் செயல்பட்ட பிரச்சாரம்: "${b.name}" (${CHANNEL_LABELS[b.channel]}) — செலவு ${money(b.spend)}, வருவாய் ${money(b.revenue)}, லீட்கள் ${b.leads}, ROI ${pct(b.roi)}.\nதரவரிசை அடிப்படை: ${res.basisExplanation}.\nஇவை கைமுறையாக / CSV மூலம் பதிவான அளவீடுகளிலிருந்து கணக்கிடப்பட்டவை (நேரடி தள இணைப்பு இல்லை).`
          : `Best campaign for ${p.label} (${p.from} to ${p.to}): "${b.name}" (${CHANNEL_LABELS[b.channel]}) — spend ${money(b.spend)}, revenue ${money(b.revenue)}, ${b.leads} lead(s), ROI ${pct(b.roi)}.\nRanking basis: ${res.basisExplanation}.\nComputed from metric rows entered manually / imported from CSV (sources: ${b.sources || 'n/a'}); no live platform connection.`;
      return { answer: `${head}\n${table}${rest}` };
    },
  },
  {
    id: 'marketing.channel_views',
    department: 'marketing',
    description: 'Views (impressions) of a social channel for a period versus the previous period',
    examples: ['How many views did Instagram get?', 'இன்ஸ்டாகிராம் எத்தனை பார்வைகள் பெற்றது?'],
    match: [['views', 'view', 'impressions', 'reach', 'பார்வை', 'ரீச்'], CHANNEL_KEYWORDS],
    async handle(ctx) {
      const channel = detectChannel(ctx.text) as Channel;
      const label = CHANNEL_LABELS[channel];
      const p = parsePeriod(ctx.text, ctx.company.today, 'last7');
      const v = (await ctx.callTool<Awaited<ReturnType<typeof channelViews>>>('marketing.get_channel_metrics', { channel, from: p.from, to: p.to })).data;
      if (v.metric_rows === 0) {
        return {
          answer:
            ctx.lang === 'ta'
              ? `${p.labelTa} (${p.from} முதல் ${p.to} வரை) காலத்திற்கு ${label} அளவீடுகள் எதுவும் பதிவாகவில்லை; எனவே பார்வைகளின் எண்ணிக்கையை என்னால் கூற முடியாது. ${label} உடன் நேரடி இணைப்பு இல்லை — Marketing → Metrics பகுதியில் எண்களைப் பதிவு செய்யுங்கள் அல்லது CSV இறக்குமதி செய்யுங்கள்.`
              : `No ${label} metrics are recorded for ${p.label} (${p.from} to ${p.to}), so I cannot tell you the views. There is no live ${label} connection in this build — enter the figures in Marketing → Metrics or import the CSV export from ${label}.`,
        };
      }
      const prev = v.previous;
      const cmpEn = prev.metric_rows === 0 ? `Nothing is recorded for the previous ${v.days} day(s) (${prev.from} to ${prev.to}), so I cannot compare.` : `Previous ${v.days} day(s) (${prev.from} to ${prev.to}): ${num(prev.impressions)} views${v.changePct === null ? '' : ` → ${v.changePct > 0 ? '+' : ''}${v.changePct}%`}.`;
      const cmpTa = prev.metric_rows === 0 ? `முந்தைய ${v.days} நாட்களுக்கு (${prev.from} முதல் ${prev.to} வரை) பதிவு இல்லை; ஒப்பிட முடியாது.` : `முந்தைய ${v.days} நாட்கள் (${prev.from} முதல் ${prev.to} வரை): ${num(prev.impressions)} பார்வைகள்${v.changePct === null ? '' : ` → ${v.changePct > 0 ? '+' : ''}${v.changePct}%`}.`;
      return {
        answer:
          ctx.lang === 'ta'
            ? `${label}: ${p.labelTa} (${p.from} முதல் ${p.to} வரை) ${num(v.impressions)} பார்வைகள் (ரீச் ${num(v.reach)}, கிளிக்குகள் ${num(v.clicks)}). ${cmpTa}\nஆதாரம்: ${v.days_with_data} நாட்களுக்கான பதிவுகள் (${v.sources}); கடைசிப் பதிவு ${v.last_metric_date}. இது நேரடி ${label} இணைப்பு அல்ல.`
            : `${label} got ${num(v.impressions)} views (impressions) in ${p.label} (${p.from} to ${p.to}); reach ${num(v.reach)}, clicks ${num(v.clicks)}. ${cmpEn}\nSource: metric rows for ${v.days_with_data} of ${v.days} day(s), entered by ${v.sources}; last entry ${v.last_metric_date}. Not a live ${label} connection.`,
      };
    },
  },
  {
    id: 'marketing.spend',
    department: 'marketing',
    description: 'How much was spent on marketing in a period',
    examples: ['How much did we spend on marketing this month?', 'இந்த மாதம் மார்க்கெட்டிங்கிற்கு எவ்வளவு செலவு செய்தோம்?'],
    match: [
      ['spend', 'spent', 'செலவ'],
      ['marketing', 'advertis', 'ads', 'campaign', 'மார்க்கெட்டிங்', 'விளம்பர', 'பிரச்சார', 'சந்தைப்படுத்த'],
    ],
    async handle(ctx) {
      const p = parsePeriod(ctx.text, ctx.company.today, 'month');
      const s = (await ctx.callTool<Awaited<ReturnType<typeof spendSummary>>>('marketing.get_marketing_spend', { from: p.from, to: p.to })).data;
      const money = (n: number) => formatMoney(n, ctx.company.currency);
      if (s.metric_rows === 0) {
        return {
          answer:
            ctx.lang === 'ta'
              ? `${p.labelTa} (${p.from} முதல் ${p.to} வரை) காலத்திற்கு மார்க்கெட்டிங் செலவு எதுவும் பதிவாகவில்லை. Marketing → Metrics பகுதியில் தினசரி செலவைப் பதிவு செய்யுங்கள் அல்லது CSV இறக்குமதி செய்யுங்கள்.`
              : `No marketing spend is recorded for ${p.label} (${p.from} to ${p.to}). Record daily spend in Marketing → Metrics or import a CSV — I will not guess a figure.`,
        };
      }
      const channels = s.byChannel.map((c) => `• ${CHANNEL_LABELS[c.channel]}: ${money(c.spend)}`).join('\n');
      const camps = s.byCampaign.slice(0, 5).map((c) => `• ${c.name}: ${money(c.spend)} (budget ${money(c.budget)})`).join('\n');
      return {
        answer:
          (ctx.lang === 'ta'
            ? `${p.labelTa} (${p.from} முதல் ${p.to} வரை) பதிவான மார்க்கெட்டிங் செலவு: ${money(s.spend)}. பதிவான வருவாய்: ${money(s.revenue)}; லீட்கள்: ${s.leads}.`
            : `Recorded marketing spend for ${p.label} (${p.from} to ${p.to}): ${money(s.spend)}. Recorded revenue attributed to marketing: ${money(s.revenue)}; leads: ${s.leads}.`) +
          (channels ? `\n${ctx.lang === 'ta' ? 'சேனல் வாரியாக' : 'By channel'}:\n${channels}` : '') +
          (camps ? `\n${ctx.lang === 'ta' ? 'பிரச்சாரம் வாரியாக' : 'By campaign'}:\n${camps}` : '') +
          `\n${ctx.lang === 'ta' ? `ஆதாரம்: Marketing அளவீட்டுப் பதிவுகள் (${s.sources}); கடைசிப் பதிவு ${s.last_metric_date}. நிதிப் பேரேட்டுடன் இது ஒப்பிடப்படவில்லை.` : `Source: marketing metric rows (${s.sources}); last entry ${s.last_metric_date}. This is spend as recorded in Marketing, not reconciled with the Finance ledger. Active campaigns: ${s.activeCampaigns} with approved budgets totalling ${money(s.activeBudget)}.`}`,
      };
    },
  },
];

// ------------------------------------------------------------ analyzers ------------------------------------------------------------

export const analyzers: Analyzer[] = [
  {
    id: 'marketing.over_budget',
    department: 'marketing',
    description: 'Campaigns whose recorded spend is above the approved budget.',
    async run({ db, company }) {
      const rows = await db.query<any>(
        `SELECT c.id, c.name, c.budget, sum(m.spend) AS spend FROM mkt_campaigns c JOIN mkt_metrics m ON m.campaign_id = c.id
         WHERE c.budget > 0 AND c.status IN ('active', 'paused') GROUP BY c.id HAVING sum(m.spend) > c.budget ORDER BY sum(m.spend) - c.budget DESC LIMIT 10`,
      );
      return rows.map((r) => ({
        kind: 'campaign_over_budget',
        severity: 'warning' as const,
        title: `Campaign "${r.name}" has spent more than its budget`,
        detail: `Recorded spend ${formatMoney(r.spend, company.currency)} against an approved budget of ${formatMoney(r.budget, company.currency)} (${Math.round((r.spend / r.budget) * 100)}%).`,
        recommendation: 'Pause the campaign, or request a budget change for the Founder to approve.',
        evidence: [{ kind: 'record' as const, label: `Metric rows of "${r.name}"`, ref: `mkt_metrics:campaign_id=${r.id}`, verified: true }],
        dedupeKey: `mkt-over-budget:${r.id}:${company.today.slice(0, 7)}`,
      }));
    },
  },
  {
    id: 'marketing.low_roas',
    department: 'marketing',
    description: `Campaigns returning less revenue than they cost (ROAS below 1) on at least ${MEANINGFUL_SPEND} of spend in the last 30 days.`,
    async run({ db, company }) {
      const rows = (await campaignReport(db, addDays(company.today, -29), company.today)).filter((r) => r.spend >= MEANINGFUL_SPEND && r.roas !== null && r.roas < 1 && ['active', 'paused'].includes(r.status ?? ''));
      return rows.slice(0, 10).map((r) => ({
        kind: 'campaign_low_roas',
        severity: 'warning' as const,
        title: `Campaign "${r.name}" earned less than it cost (ROAS ${r.roas})`,
        detail: `Last 30 days: spend ${formatMoney(r.spend, company.currency)}, recorded revenue ${formatMoney(r.revenue, company.currency)}, ${r.leads} lead(s). ${r.revenue === 0 ? 'No revenue is recorded for this campaign — if sales came from it, record the revenue in the metric rows.' : ''}`.trim(),
        recommendation: 'Review the creative and audience, or pause the campaign. Changing the budget needs Founder approval.',
        evidence: [{ kind: 'record' as const, label: `Metric rows of "${r.name}" (last 30 days)`, ref: `mkt_metrics:campaign_id=${r.id}`, verified: true }, { kind: 'calculation' as const, label: 'ROAS = revenue ÷ spend', verified: true }],
        dedupeKey: `mkt-low-roas:${r.id}:${company.today.slice(0, 7)}`,
      }));
    },
  },
  {
    id: 'marketing.nothing_scheduled',
    department: 'marketing',
    description: 'Warns when the content calendar is empty for the next 7 days.',
    async run({ db, company }) {
      const c = await db.one<any>(
        `SELECT (SELECT count(*)::int FROM mkt_posts) AS posts_total,
                (SELECT count(*)::int FROM mkt_campaigns WHERE status = 'active') AS active_campaigns,
                (SELECT count(*)::int FROM mkt_posts WHERE scheduled_date BETWEEN $1::date AND $1::date + 7 AND status <> 'published') AS upcoming,
                (SELECT max(scheduled_date) FROM mkt_posts) AS last_scheduled`,
        [company.today],
      );
      if (c.upcoming > 0 || (c.posts_total === 0 && c.active_campaigns === 0)) return [];
      return [
        {
          kind: 'content_calendar_empty',
          severity: 'info',
          title: 'Nothing is scheduled in the content calendar for the next 7 days',
          detail: `${c.posts_total} post(s) exist in the calendar${c.last_scheduled ? `; the latest scheduled date is ${c.last_scheduled}` : ''}. ${c.active_campaigns} campaign(s) are active.`,
          recommendation: 'Draft posts for the coming week in Marketing → Content calendar and send them for approval.',
          evidence: [{ kind: 'record', label: 'Content calendar', ref: `mkt_posts:${company.today}..+7d`, verified: true }],
          dedupeKey: `mkt-nothing-scheduled:${company.today}`,
        },
      ];
    },
  },
  {
    id: 'marketing.stale_metrics',
    department: 'marketing',
    description: 'Data gap: active campaigns whose metrics have not been updated for 3 or more days.',
    async run({ db, company }) {
      const rows = await db.query<any>(
        `SELECT c.id, c.name, c.channel, max(m.metric_date) AS last_metric_date, c.launched_at::date AS launched_on
         FROM mkt_campaigns c LEFT JOIN mkt_metrics m ON m.campaign_id = c.id
         WHERE c.status = 'active' GROUP BY c.id
         HAVING COALESCE(max(m.metric_date), c.launched_at::date) <= $1::date - 3 ORDER BY c.name LIMIT 10`,
        [company.today],
      );
      return rows.map((r) => ({
        kind: 'data_gap',
        severity: 'info' as const,
        title: `No metrics for active campaign "${r.name}" since ${r.last_metric_date ?? `its launch on ${r.launched_on}`}`,
        detail: `The campaign is active on ${CHANNEL_LABELS[r.channel as Channel]} but ${r.last_metric_date ? `the last metric row is dated ${r.last_metric_date}` : 'no metric rows were ever recorded'}. There is no live platform connection, so performance is unknown until the figures are entered.`,
        recommendation: 'Enter the daily figures in Marketing → Metrics or import the platform CSV export.',
        evidence: [{ kind: 'record' as const, label: `Metric rows of "${r.name}"`, ref: `mkt_metrics:campaign_id=${r.id}`, verified: true }],
        dedupeKey: `mkt-stale-metrics:${r.id}:${company.today}`,
      }));
    },
  },
];

// ------------------------------------------------------------ orchestration requests ------------------------------------------------------------

const summaryPayload = z.object({ from: isoDate.optional(), to: isoDate.optional() });

export const requests: Record<string, RequestHandler> = {
  /** { from?, to? } → { campaigns: [{ id, name, channel, spend, leads, revenue, roi }] } (default: this month to date). */
  campaign_summary: async ({ db, company, payload }) => {
    const p = summaryPayload.parse(payload);
    const from = p.from ?? startOfMonth(company.today);
    const to = p.to ?? company.today;
    const rows = await campaignReport(db, from, to);
    return {
      response: { from, to, source: 'manual entry / CSV import (no live platform connection)', campaigns: rows.map((r) => ({ id: r.id, name: r.name, channel: r.channel, status: r.status, spend: r.spend, leads: r.leads, revenue: r.revenue, roi: r.roi })) },
      evidence: [metricsEvidence(from, to, ':campaign')],
    };
  },
};

// ------------------------------------------------------------ snapshot ------------------------------------------------------------

export const snapshot: SnapshotProvider = async (db: TenantDb, company: CompanyContext): Promise<DepartmentSnapshot> => {
  const from = startOfMonth(company.today);
  const s = await spendSummary(db, from, company.today);
  const c = await db.one<any>(
    `SELECT (SELECT count(*)::int FROM mkt_campaigns WHERE status = 'active') AS active,
            (SELECT count(*)::int FROM mkt_campaigns WHERE status = 'pending') AS pending,
            (SELECT count(*)::int FROM mkt_posts WHERE scheduled_date BETWEEN $1::date AND $1::date + 7 AND status <> 'published') AS upcoming,
            (SELECT count(*)::int FROM mkt_posts WHERE status = 'approved') AS to_publish`,
    [company.today],
  );
  const snap: DepartmentSnapshot = {
    department: 'marketing',
    metrics: [
      { key: 'spend_month', label: 'Marketing spend this month (recorded)', value: s.spend, unit: company.currency, verified: true },
      { key: 'leads_month', label: 'Marketing leads this month (recorded)', value: s.leads, verified: true },
      { key: 'active_campaigns', label: 'Active campaigns', value: c.active, verified: true },
      { key: 'posts_next_7d', label: 'Posts scheduled in the next 7 days', value: c.upcoming, verified: true },
    ],
    highlights: [],
    dataGaps: [],
    evidence: [metricsEvidence(from, company.today), { kind: 'record', label: 'Campaigns and content calendar', ref: 'mkt_campaigns,mkt_posts', verified: true }],
  };
  if (s.spend > 0) snap.metrics.splice(2, 0, { key: 'roas_month', label: 'ROAS this month (recorded revenue ÷ spend)', value: Math.round((s.revenue / s.spend) * 100) / 100, verified: true });
  if (c.pending) snap.highlights.push(`${c.pending} campaign launch(es) waiting for Founder approval.`);
  if (c.to_publish) snap.highlights.push(`${c.to_publish} approved post(s) are waiting to be published manually.`);
  if (s.metric_rows === 0) snap.dataGaps.push('No marketing metrics are recorded this month. Enter them in Marketing → Metrics or import a CSV (no live social/ads connection exists).');
  return snap;
};

export { buildUtmUrl };
