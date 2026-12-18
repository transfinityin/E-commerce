import { randomBytes } from 'node:crypto';
import { addDays, badRequest, conflict, daysBetween, endOfMonth, formatMoney, notFound, parseCsv, startOfMonth, type EvidenceRef } from '@transfinity/shared';
import type { TenantDb } from '@transfinity/database';
import type { ProposalInput } from '@transfinity/approval-engine';
import { requestDepartment, type CompanyContext } from '@transfinity/ai-core';

/**
 * Digital Marketing business logic.
 * There is NO live connection to Instagram, Facebook, Google Ads or any other platform in this
 * build: every metric row is typed in or imported from CSV and keeps its `source`. Reports are
 * computed only from those rows.
 */
export const CHANNELS = ['instagram', 'facebook', 'google_ads', 'youtube', 'whatsapp', 'email', 'linkedin', 'sms', 'website', 'offline', 'other'] as const;
export type Channel = (typeof CHANNELS)[number];
export const CHANNEL_LABELS: Record<Channel, string> = {
  instagram: 'Instagram',
  facebook: 'Facebook',
  google_ads: 'Google Ads',
  youtube: 'YouTube',
  whatsapp: 'WhatsApp',
  email: 'Email',
  linkedin: 'LinkedIn',
  sms: 'SMS',
  website: 'Website',
  offline: 'Offline',
  other: 'Other',
};
export const NO_LIVE_API_NOTICE =
  'No live connection to Instagram, Facebook, Google Ads or any other platform exists in this build. Metrics come from manual entry or CSV import and are labelled with their source.';
export const MANUAL_PUBLISH_NOTICE =
  'No social media API is connected: when the Founder approves a post it is marked "approved — publish manually". A person publishes it and then records the public URL and time with "Mark as published".';
/** Spend (company currency, last 30 days) below which a low ROAS is not reported. */
export const MEANINGFUL_SPEND = 1000;

const isChannel = (v: string): v is Channel => (CHANNELS as readonly string[]).includes(v);

// ------------------------------------------------------------ periods ------------------------------------------------------------

export interface Period {
  from: string;
  to: string;
  label: string;
  labelTa: string;
}

/** Understand "today / this week / last week / this month / last month" in English and Tamil; otherwise use the default. */
export function parsePeriod(text: string, today: string, fallback: 'month' | 'last7' | 'last30' = 'last30'): Period {
  const t = text.toLowerCase();
  const has = (...words: string[]) => words.some((w) => t.includes(w));
  if (has('last month', 'previous month', 'கடந்த மாத', 'சென்ற மாத')) {
    const prevEnd = addDays(startOfMonth(today), -1);
    return { from: startOfMonth(prevEnd), to: endOfMonth(prevEnd), label: 'last month', labelTa: 'கடந்த மாதம்' };
  }
  if (has('this month', 'இந்த மாத')) return { from: startOfMonth(today), to: today, label: 'this month', labelTa: 'இந்த மாதம்' };
  if (has('last week', 'previous week', 'கடந்த வார', 'சென்ற வார')) return { from: addDays(today, -13), to: addDays(today, -7), label: 'the previous 7 days', labelTa: 'முந்தைய 7 நாட்கள்' };
  if (has('this week', 'இந்த வார')) return { from: addDays(today, -6), to: today, label: 'the last 7 days', labelTa: 'கடந்த 7 நாட்கள்' };
  if (has('yesterday', 'நேற்று')) return { from: addDays(today, -1), to: addDays(today, -1), label: 'yesterday', labelTa: 'நேற்று' };
  if (has('today', 'இன்று')) return { from: today, to: today, label: 'today', labelTa: 'இன்று' };
  if (fallback === 'month') return { from: startOfMonth(today), to: today, label: 'this month', labelTa: 'இந்த மாதம்' };
  if (fallback === 'last7') return { from: addDays(today, -6), to: today, label: 'the last 7 days', labelTa: 'கடந்த 7 நாட்கள்' };
  return { from: addDays(today, -29), to: today, label: 'the last 30 days', labelTa: 'கடந்த 30 நாட்கள்' };
}

const CHANNEL_WORDS: [Channel, string[]][] = [
  ['instagram', ['instagram', 'insta', 'இன்ஸ்டாகிராம்', 'இன்ஸ்டா']],
  ['facebook', ['facebook', 'ஃபேஸ்புக்', 'பேஸ்புக்', 'முகநூல்']],
  ['youtube', ['youtube', 'யூடியூப்']],
  ['google_ads', ['google ads', 'google', 'கூகுள்']],
  ['whatsapp', ['whatsapp', 'வாட்ஸ்அப்', 'வாட்ஸ்ஆப்']],
  ['linkedin', ['linkedin', 'லிங்க்ட்இன்']],
  ['email', ['email', 'மின்னஞ்சல்']],
  ['website', ['website', 'இணையதள']],
];
export const CHANNEL_KEYWORDS = CHANNEL_WORDS.flatMap(([, words]) => words);
export function detectChannel(text: string): Channel | null {
  const t = text.toLowerCase();
  return CHANNEL_WORDS.find(([, words]) => words.some((w) => t.includes(w)))?.[0] ?? null;
}

// ------------------------------------------------------------ UTM builder ------------------------------------------------------------

export interface UtmInput {
  baseUrl: string;
  source: string;
  medium: string;
  campaign: string;
  term?: string | null;
  content?: string | null;
}
const utmValue = (v: string) => v.trim().toLowerCase().replace(/\s+/g, '_');

/** Pure UTM link builder. Values are trimmed, lower-cased and spaces become underscores; other query parameters and the #fragment are kept. */
export function buildUtmUrl(input: UtmInput): string {
  let url: URL;
  try {
    url = new URL(input.baseUrl.trim());
  } catch {
    throw badRequest('The landing page must be a full URL such as https://example.com/offer');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw badRequest('Only http and https landing pages are supported');
  const fields: [string, string | null | undefined][] = [
    ['utm_source', input.source],
    ['utm_medium', input.medium],
    ['utm_campaign', input.campaign],
    ['utm_term', input.term],
    ['utm_content', input.content],
  ];
  for (const [key, raw] of fields) {
    url.searchParams.delete(key);
    const value = raw ? utmValue(raw) : '';
    if (value) url.searchParams.set(key, value);
    else if (key === 'utm_source' || key === 'utm_medium' || key === 'utm_campaign') throw badRequest(`${key} is required`);
  }
  return url.toString();
}

// ------------------------------------------------------------ approval reconciliation ------------------------------------------------------------

/** Rows waiting for a Founder decision go back to their previous state when the request was rejected, expired or cancelled. */
export async function reconcilePending(db: TenantDb): Promise<void> {
  await db.exec(
    `UPDATE mkt_campaigns c SET status = COALESCE(c.pending_from, 'draft'), pending_from = NULL, pending_approval_id = NULL,
            review_note = 'Launch request ' || a.status || COALESCE(': ' || a.decision_note, '')
     FROM approvals a WHERE a.id = c.pending_approval_id AND c.status = 'pending' AND a.status IN ('rejected', 'expired', 'cancelled')`,
  );
  await db.exec(
    `UPDATE mkt_posts p SET status = 'draft', approval_id = NULL, review_note = 'Publishing request ' || a.status || COALESCE(': ' || a.decision_note, '')
     FROM approvals a WHERE a.id = p.approval_id AND p.status = 'pending_approval' AND a.status IN ('rejected', 'expired', 'cancelled')`,
  );
}

// ------------------------------------------------------------ campaigns ------------------------------------------------------------

export interface CampaignInput {
  name: string;
  channel: Channel;
  objective?: string;
  budget?: number;
  startDate?: string | null;
  endDate?: string | null;
  landingUrl?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmTerm?: string | null;
  utmContent?: string | null;
  notes?: string;
}

const CAMPAIGN_TOTALS = `
  SELECT c.*, COALESCE(m.spend, 0) AS spend, COALESCE(m.revenue, 0) AS revenue, COALESCE(m.leads, 0) AS leads,
         COALESCE(m.impressions, 0) AS impressions, COALESCE(m.clicks, 0) AS clicks, m.last_metric_date,
         CASE WHEN c.budget > 0 THEN round(COALESCE(m.spend, 0) / c.budget * 100, 1) END AS budget_used_pct
  FROM mkt_campaigns c
  LEFT JOIN (SELECT campaign_id, sum(spend) AS spend, sum(revenue) AS revenue, sum(leads) AS leads, sum(impressions) AS impressions,
                    sum(clicks) AS clicks, max(metric_date) AS last_metric_date
             FROM mkt_metrics WHERE campaign_id IS NOT NULL GROUP BY campaign_id) m ON m.campaign_id = c.id`;

export async function listCampaigns(db: TenantDb, filter: { status?: string } = {}) {
  await reconcilePending(db);
  return db.query(`${CAMPAIGN_TOTALS} WHERE ($1::text IS NULL OR c.status = $1) ORDER BY c.created_at DESC LIMIT 500`, [filter.status ?? null]);
}

export async function getCampaignRow(db: TenantDb, id: string): Promise<any> {
  await reconcilePending(db);
  const row = await db.maybeOne(`${CAMPAIGN_TOTALS} WHERE c.id = $1`, [id]);
  if (!row) throw notFound('Campaign');
  return row;
}

export async function getCampaignDetail(db: TenantDb, id: string) {
  const campaign = await getCampaignRow(db, id);
  const approved_actions = await db.query('SELECT kind, details, approval_id, created_at FROM mkt_approved_actions WHERE campaign_id = $1 ORDER BY created_at DESC LIMIT 50', [id]);
  const posts = await db.query('SELECT id, channel, title, scheduled_date, status FROM mkt_posts WHERE campaign_id = $1 ORDER BY scheduled_date NULLS LAST LIMIT 50', [id]);
  const recent_metrics = await db.query('SELECT metric_date, impressions, reach, clicks, leads, conversions, spend, revenue, source FROM mkt_metrics WHERE campaign_id = $1 ORDER BY metric_date DESC LIMIT 60', [id]);
  return { ...campaign, approved_actions, posts, recent_metrics };
}

function utmFromInput(input: Partial<CampaignInput>) {
  return {
    landing_url: input.landingUrl,
    utm_source: input.utmSource ? utmValue(input.utmSource) : input.utmSource,
    utm_medium: input.utmMedium ? utmValue(input.utmMedium) : input.utmMedium,
    utm_campaign: input.utmCampaign ? utmValue(input.utmCampaign) : input.utmCampaign,
    utm_term: input.utmTerm ? utmValue(input.utmTerm) : input.utmTerm,
    utm_content: input.utmContent ? utmValue(input.utmContent) : input.utmContent,
  };
}

export async function createCampaign(db: TenantDb, userId: string, input: CampaignInput) {
  if (input.startDate && input.endDate && input.endDate < input.startDate) throw badRequest('The end date cannot be before the start date');
  return db.insert('mkt_campaigns', {
    name: input.name.trim(),
    channel: input.channel,
    objective: input.objective ?? '',
    budget: input.budget ?? 0,
    start_date: input.startDate ?? null,
    end_date: input.endDate ?? null,
    notes: input.notes ?? '',
    created_by: userId,
    ...utmFromInput(input),
  });
}

/** Edit campaign details. A budget can only be edited freely while the campaign is still a draft. */
export async function updateCampaign(db: TenantDb, id: string, input: Partial<CampaignInput>) {
  const current = await getCampaignRow(db, id);
  if (current.status === 'pending') throw conflict('This campaign is waiting for the Founder; it cannot be edited until the request is decided');
  if (input.budget !== undefined && input.budget !== current.budget && current.status !== 'draft') {
    throw conflict('The budget of a launched campaign can only be changed with Founder approval (use "Change budget")');
  }
  const start = input.startDate === undefined ? current.start_date : input.startDate;
  const end = input.endDate === undefined ? current.end_date : input.endDate;
  if (start && end && end < start) throw badRequest('The end date cannot be before the start date');
  await db.update('mkt_campaigns', id, {
    name: input.name?.trim(),
    channel: current.status === 'draft' ? input.channel : undefined,
    objective: input.objective,
    budget: current.status === 'draft' ? input.budget : undefined,
    start_date: input.startDate,
    end_date: input.endDate,
    notes: input.notes,
    ...utmFromInput(input),
  });
  return getCampaignRow(db, id);
}

/** Pausing or completing a campaign never commits spend, so it is a direct status change. */
export async function setCampaignStatus(db: TenantDb, id: string, status: 'paused' | 'completed') {
  const current = await getCampaignRow(db, id);
  const allowed = status === 'paused' ? ['active'] : ['active', 'paused'];
  if (!allowed.includes(current.status)) throw conflict(`A ${current.status} campaign cannot be marked ${status}`);
  await db.update('mkt_campaigns', id, { status });
  return getCampaignRow(db, id);
}

export async function markCampaignPending(db: TenantDb, id: string, approvalId: string): Promise<void> {
  await db.exec("UPDATE mkt_campaigns SET pending_from = status, status = 'pending', pending_approval_id = $2, review_note = NULL WHERE id = $1 AND status IN ('draft', 'paused')", [id, approvalId]);
}

/** Ask Finance (through the AI CEO orchestration layer) whether the spend is affordable. Never throws: no answer is a data gap. */
export async function financeBudgetCheck(db: TenantDb, company: CompanyContext, amount: number, purpose: string): Promise<{ line: string; known: boolean; evidence: EvidenceRef[]; answer: Record<string, any> | null }> {
  const gap = (why: string) => ({
    line: `DATA GAP — Finance budget check not available (${why}). Whether ${formatMoney(amount, company.currency)} is affordable is NOT verified.`,
    known: false,
    evidence: [] as EvidenceRef[],
    answer: null,
  });
  try {
    const res = await db.savepoint(() => requestDepartment(db, { from: 'marketing', to: 'finance', type: 'budget_check', subject: purpose, payload: { amount, purpose, category: 'marketing' } }, company));
    if (res.status !== 'completed' || !res.response) return gap(res.error ?? res.status);
    const r = res.response;
    if (!r.known) return { line: `DATA GAP — Finance could not assess affordability: ${r.basis ?? 'no financial records'}.`, known: false, evidence: res.evidence, answer: r };
    const verdict = r.affordable === true ? 'AFFORDABLE' : r.affordable === false ? 'NOT AFFORDABLE' : 'affordability undetermined';
    const parts = [
      typeof r.cashBalance === 'number' ? `cash balance ${formatMoney(r.cashBalance, company.currency)}` : null,
      typeof r.budgetRemaining === 'number' ? `budget remaining ${formatMoney(r.budgetRemaining, company.currency)}` : null,
    ].filter(Boolean);
    return {
      line: `Finance budget check for ${formatMoney(amount, company.currency)}: ${verdict}${parts.length ? ` (${parts.join(', ')})` : ''}. Basis: ${r.basis ?? 'not stated'}.`,
      known: true,
      evidence: res.evidence.length ? res.evidence : [{ kind: 'record', label: 'Finance budget check', ref: `department_requests:${res.requestId}`, verified: true }],
      answer: r,
    };
  } catch (err) {
    return gap((err as Error).message);
  }
}

export async function buildLaunchProposal(db: TenantDb, company: CompanyContext, campaign: any): Promise<ProposalInput> {
  if (!['draft', 'paused'].includes(campaign.status)) throw conflict(`A ${campaign.status} campaign cannot be launched`);
  const resume = campaign.status === 'paused';
  const check = campaign.budget > 0 ? await financeBudgetCheck(db, company, campaign.budget, `${resume ? 'Resume' : 'Launch'} campaign "${campaign.name}"`) : null;
  const dates = campaign.start_date || campaign.end_date ? `${campaign.start_date ?? 'no start date'} → ${campaign.end_date ?? 'no end date'}` : 'dates not set';
  return {
    actionType: 'marketing.launch_campaign',
    title: `${resume ? 'Resume' : 'Launch'} ${CHANNEL_LABELS[campaign.channel as Channel]} campaign "${campaign.name}" (budget ${formatMoney(campaign.budget, company.currency)})`,
    summary: [
      `Campaign: ${campaign.name} on ${CHANNEL_LABELS[campaign.channel as Channel]}. Objective: ${campaign.objective || 'not stated'}. Period: ${dates}.`,
      `Budget to commit: ${formatMoney(campaign.budget, company.currency)}.${resume ? ` Already spent (recorded): ${formatMoney(campaign.spend, company.currency)}.` : ''}`,
      check ? check.line : 'No budget is set, so no finance check was requested.',
      'Approving marks the campaign active here. No ad platform is connected, so the campaign itself must be started by a person in the platform.',
    ].join('\n'),
    payload: { campaignId: campaign.id, name: campaign.name, channel: campaign.channel, budget: campaign.budget, resume },
    evidence: [{ kind: 'record', label: `Campaign "${campaign.name}"`, ref: `mkt_campaigns:${campaign.id}`, verified: true }, ...(check?.evidence ?? [])],
    costEstimate: campaign.budget,
    currency: company.currency,
    benefits: [campaign.objective ? `Pursues the stated objective: ${campaign.objective}` : 'Starts the planned campaign'],
    risks: [
      `Commits up to ${formatMoney(campaign.budget, company.currency)} of marketing spend.`,
      ...(check && !check.known ? ['Affordability was not verified by Finance (data gap).'] : []),
      ...(check?.answer?.affordable === false ? ['Finance reports this amount is NOT affordable right now.'] : []),
    ],
    relatedType: 'mkt_campaign',
    relatedId: campaign.id,
  };
}

export async function buildBudgetProposal(db: TenantDb, company: CompanyContext, campaign: any, newBudget: number, reason: string): Promise<ProposalInput> {
  if (campaign.status === 'draft') throw conflict('This campaign is still a draft — edit its budget directly');
  if (campaign.status === 'pending') throw conflict('This campaign is waiting for the Founder; its budget cannot be changed until the request is decided');
  if (newBudget === campaign.budget) throw badRequest('The new budget is the same as the current budget');
  const increase = newBudget - campaign.budget;
  const check = increase > 0 ? await financeBudgetCheck(db, company, increase, `Increase budget of campaign "${campaign.name}"`) : null;
  return {
    actionType: 'marketing.change_budget',
    title: `Change budget of "${campaign.name}" from ${formatMoney(campaign.budget, company.currency)} to ${formatMoney(newBudget, company.currency)}`,
    summary: [
      `Reason: ${reason}`,
      `Recorded so far: spend ${formatMoney(campaign.spend, company.currency)}, revenue ${formatMoney(campaign.revenue, company.currency)}, ${campaign.leads} lead(s).`,
      check ? check.line : `This ${increase < 0 ? 'reduces' : 'does not increase'} committed spend, so no finance check was requested.`,
    ].join('\n'),
    payload: { campaignId: campaign.id, previousBudget: campaign.budget, newBudget, reason },
    evidence: [{ kind: 'record', label: `Campaign "${campaign.name}" metrics`, ref: `mkt_metrics:campaign_id=${campaign.id}`, verified: true }, ...(check?.evidence ?? [])],
    costEstimate: Math.max(0, increase),
    currency: company.currency,
    benefits: [reason],
    risks: increase > 0 ? [`Commits ${formatMoney(increase, company.currency)} more spend.`, ...(check && !check.known ? ['Affordability was not verified by Finance (data gap).'] : [])] : ['A lower budget may reduce reach.'],
    relatedType: 'mkt_campaign',
    relatedId: campaign.id,
  };
}

// ------------------------------------------------------------ content calendar ------------------------------------------------------------

export interface PostInput {
  channel: Channel;
  title?: string;
  content: string;
  mediaNote?: string;
  scheduledDate?: string | null;
  campaignId?: string | null;
}
const POST_SELECT = `
  SELECT p.*, c.name AS campaign_name,
         CASE p.status WHEN 'draft' THEN 'Draft' WHEN 'pending_approval' THEN 'Waiting for Founder approval'
              WHEN 'approved' THEN 'Approved — publish manually' ELSE 'Published (recorded by a person)' END AS status_label
  FROM mkt_posts p LEFT JOIN mkt_campaigns c ON c.id = p.campaign_id`;

export async function listPosts(db: TenantDb, filter: { status?: string; from?: string; to?: string } = {}) {
  await reconcilePending(db);
  return db.query(
    `${POST_SELECT} WHERE ($1::text IS NULL OR p.status = $1) AND ($2::date IS NULL OR p.scheduled_date >= $2) AND ($3::date IS NULL OR p.scheduled_date <= $3)
     ORDER BY p.scheduled_date NULLS LAST, p.created_at DESC LIMIT 500`,
    [filter.status ?? null, filter.from ?? null, filter.to ?? null],
  );
}
export async function getPost(db: TenantDb, id: string): Promise<any> {
  await reconcilePending(db);
  const row = await db.maybeOne(`${POST_SELECT} WHERE p.id = $1`, [id]);
  if (!row) throw notFound('Post');
  return row;
}
async function assertCampaign(db: TenantDb, campaignId: string | null | undefined): Promise<any | null> {
  if (!campaignId) return null;
  const c = await db.maybeOne('SELECT id, name, channel FROM mkt_campaigns WHERE id = $1', [campaignId]);
  if (!c) throw notFound('Campaign');
  return c;
}
export async function createPost(db: TenantDb, userId: string | null, input: PostInput) {
  await assertCampaign(db, input.campaignId);
  const row = await db.insert('mkt_posts', {
    channel: input.channel,
    title: input.title ?? '',
    content: input.content,
    media_note: input.mediaNote ?? '',
    scheduled_date: input.scheduledDate ?? null,
    campaign_id: input.campaignId ?? null,
    created_by: userId,
  });
  return getPost(db, row.id);
}
export async function updatePost(db: TenantDb, id: string, input: Partial<PostInput>) {
  const current = await getPost(db, id);
  if (current.status !== 'draft') throw conflict(`Only a draft can be edited; this post is "${current.status_label}"`);
  await assertCampaign(db, input.campaignId);
  await db.update('mkt_posts', id, { channel: input.channel, title: input.title, content: input.content, media_note: input.mediaNote, scheduled_date: input.scheduledDate, campaign_id: input.campaignId });
  return getPost(db, id);
}
export async function deletePost(db: TenantDb, id: string): Promise<any> {
  const current = await getPost(db, id);
  if (current.status !== 'draft') throw conflict('Only a draft post can be deleted');
  await db.exec('DELETE FROM mkt_posts WHERE id = $1', [id]);
  return current;
}
export function buildPublishProposal(post: any): ProposalInput {
  if (post.status !== 'draft') throw conflict(`This post is "${post.status_label}" and cannot be sent for approval again`);
  const channel = CHANNEL_LABELS[post.channel as Channel];
  return {
    actionType: 'marketing.publish_post',
    title: `Publish ${channel} post${post.title ? ` "${post.title}"` : ''}${post.scheduled_date ? ` on ${post.scheduled_date}` : ''}`,
    summary: `Channel: ${channel}\nScheduled: ${post.scheduled_date ?? 'no date set'}${post.campaign_name ? `\nCampaign: ${post.campaign_name}` : ''}${post.media_note ? `\nMedia: ${post.media_note}` : ''}\n\nText to publish:\n${post.content}\n\n${MANUAL_PUBLISH_NOTICE}`,
    payload: { postId: post.id, channel: post.channel, content: post.content, scheduledDate: post.scheduled_date ?? null },
    evidence: [{ kind: 'record', label: 'Content calendar post', ref: `mkt_posts:${post.id}`, verified: true }],
    benefits: ['Keeps the content calendar moving with Founder-approved wording.'],
    risks: ['Published content is public and speaks for the company.'],
    relatedType: 'mkt_post',
    relatedId: post.id,
  };
}
export async function markPostPending(db: TenantDb, id: string, approvalId: string): Promise<void> {
  await db.exec("UPDATE mkt_posts SET status = 'pending_approval', approval_id = $2, review_note = NULL WHERE id = $1 AND status = 'draft'", [id, approvalId]);
}
/** A person confirms they published an approved post and records where and when. */
export async function markPostPublished(db: TenantDb, userId: string, id: string, input: { publicUrl?: string | null; publishedAt?: string | null }) {
  const current = await getPost(db, id);
  if (current.status !== 'approved') throw conflict(`Only a Founder-approved post can be recorded as published; this post is "${current.status_label}"`);
  const at = input.publishedAt ? new Date(input.publishedAt) : new Date();
  if (Number.isNaN(at.getTime())) throw badRequest('The publish time is not a valid date/time');
  if (at.getTime() > Date.now() + 5 * 60_000) throw badRequest('The publish time cannot be in the future — record it after the post is live');
  await db.update('mkt_posts', id, { status: 'published', published_url: input.publicUrl ?? null, published_at: at, published_recorded_by: userId });
  return getPost(db, id);
}

// ------------------------------------------------------------ metrics ------------------------------------------------------------

export interface MetricInput {
  date: string;
  channel?: Channel;
  campaignId?: string | null;
  impressions?: number;
  reach?: number;
  clicks?: number;
  leads?: number;
  conversions?: number;
  spend?: number;
  revenue?: number;
  note?: string;
}

/** Insert or replace the row for (date, channel, campaign). Returns whether a new row was created. */
async function upsertMetric(db: TenantDb, userId: string | null, m: Required<Pick<MetricInput, 'date'>> & MetricInput & { channel: Channel }, source: 'manual' | 'csv', batch: string | null) {
  return db.one<{ id: string; inserted: boolean }>(
    `INSERT INTO mkt_metrics (company_id, metric_date, channel, campaign_id, impressions, reach, clicks, leads, conversions, spend, revenue, source, import_batch, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (company_id, metric_date, channel, (COALESCE(campaign_id, '00000000-0000-0000-0000-000000000000'::uuid)))
     DO UPDATE SET impressions = EXCLUDED.impressions, reach = EXCLUDED.reach, clicks = EXCLUDED.clicks, leads = EXCLUDED.leads, conversions = EXCLUDED.conversions,
                   spend = EXCLUDED.spend, revenue = EXCLUDED.revenue, source = EXCLUDED.source, import_batch = EXCLUDED.import_batch, note = EXCLUDED.note
     RETURNING id, (xmax = 0) AS inserted`,
    [db.companyId, m.date, m.channel, m.campaignId ?? null, m.impressions ?? 0, m.reach ?? 0, m.clicks ?? 0, m.leads ?? 0, m.conversions ?? 0, m.spend ?? 0, m.revenue ?? 0, source, batch, m.note ?? '', userId],
  );
}

export async function recordMetric(db: TenantDb, userId: string, input: MetricInput) {
  const campaign = await assertCampaign(db, input.campaignId);
  const channel = input.channel ?? (campaign?.channel as Channel | undefined);
  if (!channel) throw badRequest('Choose a channel (or a campaign, whose channel is then used)');
  const res = await upsertMetric(db, userId, { ...input, channel }, 'manual', null);
  const row = await db.one<any>('SELECT * FROM mkt_metrics WHERE id = $1', [res.id]);
  return { ...row, replaced_existing: !res.inserted } as Record<string, any>;
}

export async function listMetrics(db: TenantDb, f: { from?: string; to?: string; channel?: string; campaignId?: string } = {}) {
  return db.query(
    `SELECT m.*, c.name AS campaign_name FROM mkt_metrics m LEFT JOIN mkt_campaigns c ON c.id = m.campaign_id
     WHERE ($1::date IS NULL OR m.metric_date >= $1) AND ($2::date IS NULL OR m.metric_date <= $2) AND ($3::text IS NULL OR m.channel = $3) AND ($4::uuid IS NULL OR m.campaign_id = $4)
     ORDER BY m.metric_date DESC, m.channel LIMIT 1000`,
    [f.from ?? null, f.to ?? null, f.channel ?? null, f.campaignId ?? null],
  );
}
export async function deleteMetric(db: TenantDb, id: string): Promise<any> {
  const row = await db.maybeOne('DELETE FROM mkt_metrics WHERE id = $1 RETURNING *', [id]);
  if (!row) throw notFound('Metric row');
  return row;
}
export async function listImports(db: TenantDb) {
  return db.query(
    `SELECT import_batch, count(*)::int AS rows, min(metric_date) AS first_date, max(metric_date) AS last_date, sum(spend) AS spend, max(updated_at) AS imported_at
     FROM mkt_metrics WHERE source = 'csv' AND import_batch IS NOT NULL GROUP BY import_batch ORDER BY max(updated_at) DESC LIMIT 100`,
  );
}

function parseDate(raw: string): string | null {
  const v = raw.trim();
  let m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  let iso: string | null = m ? v : null;
  if (!iso) {
    m = v.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/); // DD/MM/YYYY
    if (m) iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  if (!iso) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
}
function parseAmount(raw: string | undefined, integer: boolean): number | null {
  const v = (raw ?? '').replace(/[,₹$€£\s]/g, '');
  if (v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) return null;
  return n;
}

export interface ImportResult {
  batch: string;
  totalRows: number;
  imported: number;
  replaced: number;
  skipped: number;
  errors: { row: number; message: string }[];
}

/**
 * CSV import. Columns: date, channel, campaign (optional name), impressions (or views), reach, clicks, leads,
 * conversions, spend, revenue. Invalid rows are skipped and reported with their row number; valid rows are saved
 * with source "csv". A row for an existing (date, channel, campaign) replaces the earlier figures.
 */
export async function importMetricsCsv(db: TenantDb, userId: string, text: string, filename = 'pasted.csv'): Promise<ImportResult> {
  const rows = parseCsv(text);
  if (rows.length === 0) throw badRequest('The CSV has no data rows. Expected a header such as: date,channel,campaign,impressions,reach,clicks,leads,conversions,spend,revenue');
  if (!('date' in rows[0])) throw badRequest('The CSV needs a "date" column (YYYY-MM-DD or DD/MM/YYYY)');
  if (rows.length > 5000) throw badRequest('At most 5000 rows can be imported at once');
  const campaigns = new Map((await db.query<{ id: string; name: string; channel: Channel }>('SELECT id, name, channel FROM mkt_campaigns')).map((c) => [c.name.trim().toLowerCase(), c]));
  const batch = `${new Date().toISOString().slice(0, 19)}Z ${filename.slice(0, 80)} #${randomBytes(3).toString('hex')}`;
  const result: ImportResult = { batch, totalRows: rows.length, imported: 0, replaced: 0, skipped: 0, errors: [] };
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const line = i + 2; // spreadsheet row number: the header is row 1
    const fail = (message: string) => {
      result.skipped++;
      if (result.errors.length < 100) result.errors.push({ row: line, message });
    };
    const date = parseDate(r.date ?? '');
    if (!date) {
      fail(`"${r.date ?? ''}" is not a valid date (use YYYY-MM-DD or DD/MM/YYYY)`);
      continue;
    }
    const campaignName = (r.campaign ?? r.campaign_name ?? '').trim();
    const campaign = campaignName ? campaigns.get(campaignName.toLowerCase()) : undefined;
    if (campaignName && !campaign) {
      fail(`campaign "${campaignName}" does not exist — create it first or leave the column empty`);
      continue;
    }
    const rawChannel = (r.channel ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    const channel = rawChannel || campaign?.channel || '';
    if (!isChannel(channel)) {
      fail(rawChannel ? `unknown channel "${r.channel}" (allowed: ${CHANNELS.join(', ')})` : 'channel is missing');
      continue;
    }
    const nums = {
      impressions: parseAmount(r.impressions ?? r.views, true),
      reach: parseAmount(r.reach, true),
      clicks: parseAmount(r.clicks, true),
      leads: parseAmount(r.leads, true),
      conversions: parseAmount(r.conversions, true),
      spend: parseAmount(r.spend ?? r.cost, false),
      revenue: parseAmount(r.revenue, false),
    };
    const bad = Object.entries(nums).find(([, v]) => v === null);
    if (bad) {
      fail(`${bad[0]} must be a non-negative ${bad[0] === 'spend' || bad[0] === 'revenue' ? 'number' : 'whole number'}`);
      continue;
    }
    const key = `${date}|${channel}|${campaign?.id ?? ''}`;
    if (seen.has(key)) {
      fail('duplicate of an earlier row in this file (same date, channel and campaign)');
      continue;
    }
    seen.add(key);
    const res = await upsertMetric(db, userId, { date, channel, campaignId: campaign?.id ?? null, ...(nums as Record<keyof typeof nums, number>), note: r.note ?? '' }, 'csv', batch);
    if (res.inserted) result.imported++;
    else result.replaced++;
  }
  return result;
}

// ------------------------------------------------------------ reports ------------------------------------------------------------

const RATIOS = `
  CASE WHEN impressions > 0 THEN round(clicks::numeric / impressions * 100, 2) END AS ctr,
  CASE WHEN clicks > 0 THEN round(spend / clicks, 2) END AS cpc,
  CASE WHEN leads > 0 THEN round(spend / leads, 2) END AS cpl,
  CASE WHEN clicks > 0 THEN round(conversions::numeric / clicks * 100, 2) END AS conversion_rate,
  CASE WHEN spend > 0 THEN round(revenue / spend, 2) END AS roas,
  CASE WHEN spend > 0 THEN round((revenue - spend) / spend * 100, 2) END AS roi`;
const SUMS = `COALESCE(sum(m.impressions), 0) AS impressions, COALESCE(sum(m.reach), 0) AS reach, COALESCE(sum(m.clicks), 0) AS clicks, COALESCE(sum(m.leads), 0)::int AS leads,
  COALESCE(sum(m.conversions), 0)::int AS conversions, COALESCE(sum(m.spend), 0) AS spend, COALESCE(sum(m.revenue), 0) AS revenue, count(m.id)::int AS metric_rows,
  max(m.metric_date) AS last_metric_date, COALESCE(string_agg(DISTINCT m.source, ', '), '') AS sources`;

export interface ReportRow {
  id?: string;
  name?: string;
  channel: Channel;
  status?: string;
  budget?: number;
  impressions: number;
  reach: number;
  clicks: number;
  leads: number;
  conversions: number;
  spend: number;
  revenue: number;
  metric_rows: number;
  last_metric_date: string | null;
  sources: string;
  ctr: number | null;
  cpc: number | null;
  cpl: number | null;
  conversion_rate: number | null;
  roas: number | null;
  roi: number | null;
}

/** Per-campaign totals and ratios for a period. Ratios are null when the denominator is zero (never guessed). */
export async function campaignReport(db: TenantDb, from: string, to: string): Promise<ReportRow[]> {
  return db.query<any>(
    `WITH t AS (
       SELECT c.id, c.name, c.channel, c.status, c.budget, ${SUMS}
       FROM mkt_campaigns c LEFT JOIN mkt_metrics m ON m.campaign_id = c.id AND m.metric_date BETWEEN $1 AND $2
       GROUP BY c.id)
     SELECT t.*, ${RATIOS} FROM t ORDER BY spend DESC, name`,
    [from, to],
  );
}

/** Per-channel totals and ratios for a period (campaign rows and channel-only rows together). */
export async function channelReport(db: TenantDb, from: string, to: string): Promise<ReportRow[]> {
  return db.query<any>(
    `WITH t AS (SELECT m.channel, ${SUMS} FROM mkt_metrics m WHERE m.metric_date BETWEEN $1 AND $2 GROUP BY m.channel)
     SELECT t.*, ${RATIOS} FROM t ORDER BY impressions DESC, channel`,
    [from, to],
  );
}

export type RankBasis = 'roi' | 'cpl' | 'leads' | 'clicks' | 'impressions';
export const BASIS_TEXT: Record<RankBasis, string> = {
  roi: 'ROI = (revenue − spend) ÷ spend, highest first (used because both spend and revenue are recorded)',
  cpl: 'cost per lead = spend ÷ leads, lowest first (used because no revenue is recorded against spend)',
  leads: 'number of leads, highest first (used because no spend is recorded)',
  clicks: 'number of clicks, highest first (used because no spend or leads are recorded)',
  impressions: 'number of impressions/views, highest first (used because nothing else is recorded)',
};

/** Rank campaigns on the strongest basis the recorded data supports, and say which basis was used. */
export function rankCampaigns(rows: ReportRow[]): { basis: RankBasis | null; ranked: ReportRow[]; unranked: ReportRow[] } {
  const active = rows.filter((r) => r.metric_rows > 0);
  const pick = (basis: RankBasis, eligible: (r: ReportRow) => boolean, score: (r: ReportRow) => number) => {
    const ranked = active.filter(eligible).sort((a, b) => score(b) - score(a) || b.leads - a.leads || (a.name ?? '').localeCompare(b.name ?? ''));
    return { basis, ranked, unranked: active.filter((r) => !eligible(r)) };
  };
  if (active.some((r) => r.spend > 0 && r.revenue > 0)) return pick('roi', (r) => r.spend > 0, (r) => r.roi ?? -Infinity);
  if (active.some((r) => r.spend > 0 && r.leads > 0)) return pick('cpl', (r) => r.spend > 0 && r.leads > 0, (r) => -(r.cpl ?? Infinity));
  if (active.some((r) => r.leads > 0)) return pick('leads', (r) => r.leads > 0, (r) => r.leads);
  if (active.some((r) => r.clicks > 0)) return pick('clicks', (r) => r.clicks > 0, (r) => r.clicks);
  if (active.some((r) => r.impressions > 0)) return pick('impressions', (r) => r.impressions > 0, (r) => r.impressions);
  return { basis: null, ranked: [], unranked: active };
}

export async function bestCampaign(db: TenantDb, from: string, to: string) {
  const rows = await campaignReport(db, from, to);
  const { basis, ranked, unranked } = rankCampaigns(rows);
  return { from, to, basis, basisExplanation: basis ? BASIS_TEXT[basis] : null, best: ranked[0] ?? null, ranking: ranked, notRanked: unranked, campaignsTotal: rows.length };
}

/** Views (impressions), reach and clicks of one channel for a period, compared with the period of equal length just before it. */
export async function channelViews(db: TenantDb, channel: Channel, from: string, to: string) {
  const days = daysBetween(from, to) + 1;
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(days - 1));
  const q = (a: string, b: string) =>
    db.one<any>(
      `SELECT COALESCE(sum(impressions), 0) AS impressions, COALESCE(sum(reach), 0) AS reach, COALESCE(sum(clicks), 0) AS clicks, count(*)::int AS metric_rows,
              count(DISTINCT metric_date)::int AS days_with_data, max(metric_date) AS last_metric_date, COALESCE(string_agg(DISTINCT source, ', '), '') AS sources
       FROM mkt_metrics WHERE channel = $1 AND metric_date BETWEEN $2 AND $3`,
      [channel, a, b],
    );
  const current = await q(from, to);
  const previous = await q(prevFrom, prevTo);
  const changePct = previous.metric_rows > 0 && previous.impressions > 0 ? Math.round(((current.impressions - previous.impressions) / previous.impressions) * 1000) / 10 : null;
  return { channel, from, to, days, ...current, previous: { from: prevFrom, to: prevTo, ...previous }, changePct };
}

export interface SpendSummary {
  from: string;
  to: string;
  spend: number;
  revenue: number;
  leads: number;
  metric_rows: number;
  last_metric_date: string | null;
  sources: string;
  byChannel: { channel: Channel; spend: number }[];
  byCampaign: { id: string; name: string; spend: number; budget: number }[];
  activeBudget: number;
  activeCampaigns: number;
}
export async function spendSummary(db: TenantDb, from: string, to: string): Promise<SpendSummary> {
  const total = await db.one<Pick<SpendSummary, 'spend' | 'revenue' | 'leads' | 'metric_rows' | 'last_metric_date' | 'sources'>>(
    `SELECT COALESCE(sum(spend), 0) AS spend, COALESCE(sum(revenue), 0) AS revenue, COALESCE(sum(leads), 0)::int AS leads, count(*)::int AS metric_rows,
            max(metric_date) AS last_metric_date, COALESCE(string_agg(DISTINCT source, ', '), '') AS sources
     FROM mkt_metrics WHERE metric_date BETWEEN $1 AND $2`,
    [from, to],
  );
  const byChannel = await db.query<{ channel: Channel; spend: number }>('SELECT channel, sum(spend) AS spend FROM mkt_metrics WHERE metric_date BETWEEN $1 AND $2 GROUP BY channel HAVING sum(spend) > 0 ORDER BY sum(spend) DESC', [from, to]);
  const byCampaign = await db.query<{ id: string; name: string; spend: number; budget: number }>(
    `SELECT c.id, c.name, c.budget, sum(m.spend) AS spend FROM mkt_metrics m JOIN mkt_campaigns c ON c.id = m.campaign_id
     WHERE m.metric_date BETWEEN $1 AND $2 GROUP BY c.id HAVING sum(m.spend) > 0 ORDER BY sum(m.spend) DESC`,
    [from, to],
  );
  const budgets = await db.one<{ active_budget: number; active_campaigns: number }>("SELECT COALESCE(sum(budget), 0) AS active_budget, count(*)::int AS active_campaigns FROM mkt_campaigns WHERE status = 'active'");
  return { from, to, ...total, byChannel, byCampaign, activeBudget: budgets.active_budget, activeCampaigns: budgets.active_campaigns };
}

// ------------------------------------------------------------ UTM links & personas ------------------------------------------------------------

export async function saveUtmLink(db: TenantDb, userId: string | null, input: UtmInput & { label?: string; campaignId?: string | null }) {
  await assertCampaign(db, input.campaignId);
  const fullUrl = buildUtmUrl(input);
  const params = new URL(fullUrl).searchParams;
  return db.insert('mkt_utm_links', {
    campaign_id: input.campaignId ?? null,
    label: input.label ?? '',
    base_url: input.baseUrl.trim(),
    utm_source: params.get('utm_source'),
    utm_medium: params.get('utm_medium'),
    utm_campaign: params.get('utm_campaign'),
    utm_term: params.get('utm_term'),
    utm_content: params.get('utm_content'),
    full_url: fullUrl,
    created_by: userId,
  });
}
export const listUtmLinks = (db: TenantDb) =>
  db.query('SELECT u.*, c.name AS campaign_name FROM mkt_utm_links u LEFT JOIN mkt_campaigns c ON c.id = u.campaign_id ORDER BY u.created_at DESC LIMIT 500');

export interface PersonaInput {
  name: string;
  description?: string;
  demographics?: string;
  painPoints?: string;
  preferredChannels?: string;
  notes?: string;
}
const personaCols = (i: Partial<PersonaInput>) => ({ name: i.name?.trim(), description: i.description, demographics: i.demographics, pain_points: i.painPoints, preferred_channels: i.preferredChannels, notes: i.notes });
export const listPersonas = (db: TenantDb) => db.query('SELECT * FROM mkt_personas ORDER BY name LIMIT 200');
export const createPersona = (db: TenantDb, userId: string, input: PersonaInput) => db.insert('mkt_personas', { ...personaCols(input), created_by: userId });
export async function updatePersona(db: TenantDb, id: string, input: Partial<PersonaInput>) {
  const row = await db.update('mkt_personas', id, personaCols(input));
  if (!row) throw notFound('Persona');
  return row;
}
