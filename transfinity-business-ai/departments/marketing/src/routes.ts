import { z } from 'zod';
import { ROLE_SETS, addDays, badRequest, notFound, startOfMonth } from '@transfinity/shared';
import { audit } from '@transfinity/database';
import { requestAction } from '@transfinity/approval-engine';
import { idParams, type RouteKit } from '@transfinity/department-kit';
import {
  CHANNELS,
  bestCampaign,
  buildBudgetProposal,
  buildLaunchProposal,
  buildPublishProposal,
  buildUtmUrl,
  campaignReport,
  channelReport,
  channelViews,
  createCampaign,
  createPersona,
  createPost,
  deleteMetric,
  deletePost,
  getCampaignDetail,
  getCampaignRow,
  getPost,
  importMetricsCsv,
  listCampaigns,
  listImports,
  listMetrics,
  listPersonas,
  listPosts,
  listUtmLinks,
  markCampaignPending,
  markPostPending,
  markPostPublished,
  recordMetric,
  saveUtmLink,
  setCampaignStatus,
  spendSummary,
  updateCampaign,
  updatePersona,
  updatePost,
} from './service';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date format YYYY-MM-DD');
const channel = z.enum(CHANNELS);
const money = z.coerce.number().nonnegative().max(1e11);
const count = z.coerce.number().int().nonnegative().max(1e12);
const optText = (max: number) => z.string().max(max).optional();
const nullableDate = z.union([isoDate, z.literal('').transform(() => null), z.null()]).optional();
const nullableId = z.union([z.uuid(), z.literal('').transform(() => null), z.null()]).optional();

const campaignInput = z.object({
  name: z.string().trim().min(2).max(200),
  channel,
  objective: optText(500),
  budget: money.optional(),
  startDate: nullableDate,
  endDate: nullableDate,
  landingUrl: optText(1000).nullable(),
  utmSource: optText(100).nullable(),
  utmMedium: optText(100).nullable(),
  utmCampaign: optText(100).nullable(),
  utmTerm: optText(100).nullable(),
  utmContent: optText(100).nullable(),
  notes: optText(4000),
});
const postInput = z.object({
  channel,
  title: optText(200),
  content: z.string().trim().min(1).max(5000),
  mediaNote: optText(1000),
  scheduledDate: nullableDate,
  campaignId: nullableId,
});
const metricInput = z.object({
  date: isoDate,
  channel: z.union([channel, z.literal('').transform(() => undefined)]).optional(),
  campaignId: nullableId,
  impressions: count.optional(),
  reach: count.optional(),
  clicks: count.optional(),
  leads: count.optional(),
  conversions: count.optional(),
  spend: money.optional(),
  revenue: money.optional(),
  note: optText(500),
});
const utmInput = z.object({
  baseUrl: z.string().trim().min(8).max(1000),
  source: z.string().trim().min(1).max(100),
  medium: z.string().trim().min(1).max(100),
  campaign: z.string().trim().min(1).max(100),
  term: optText(100),
  content: optText(100),
});
const personaInput = z.object({ name: z.string().trim().min(2).max(120), description: optText(2000), demographics: optText(2000), painPoints: optText(2000), preferredChannels: optText(500), notes: optText(4000) });
const periodQuery = z.object({ from: isoDate.optional(), to: isoDate.optional() });

export function routes(kit: RouteKit): void {
  const range = (today: string, q: { from?: string; to?: string }, days = 29) => {
    const from = q.from ?? addDays(today, -days);
    const to = q.to ?? today;
    if (to < from) throw badRequest('"to" cannot be before "from"');
    return { from, to };
  };

  // ---------------- campaigns ----------------
  kit.route({ method: 'GET', path: '/campaigns', roles: ROLE_SETS.staff, query: z.object({ status: z.enum(['draft', 'pending', 'active', 'paused', 'completed']).optional() }), handler: ({ db, query }) => listCampaigns(db, query) });
  kit.route({
    method: 'POST',
    path: '/campaigns',
    body: campaignInput,
    async handler({ db, actor, body }) {
      const row = await createCampaign(db, actor.userId, body);
      await audit(db, actor, { action: 'marketing.campaign.create', entityType: 'mkt_campaign', entityId: row.id, summary: `Campaign draft created: ${row.name}` });
      return row;
    },
  });
  kit.route({ method: 'GET', path: '/campaigns/:id', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, params }) => getCampaignDetail(db, params.id) });
  kit.route({
    method: 'PATCH',
    path: '/campaigns/:id',
    params: idParams,
    body: campaignInput.partial(),
    async handler({ db, actor, params, body }) {
      const row = await updateCampaign(db, params.id, body);
      await audit(db, actor, { action: 'marketing.campaign.update', entityType: 'mkt_campaign', entityId: row.id, summary: `Campaign updated: ${row.name}` });
      return row;
    },
  });
  // Consequential: launching (or resuming) commits spend → approval engine.
  kit.route({
    method: 'POST',
    path: '/campaigns/:id/launch',
    params: idParams,
    async handler({ db, actor, company, params }) {
      const campaign = await getCampaignRow(db, params.id);
      const res = await requestAction(db, actor, await buildLaunchProposal(db, company, campaign));
      if (!res.executed && ['pending', 'approved'].includes(res.approval.status)) await markCampaignPending(db, campaign.id, res.approval.id);
      return { ...res, campaign: await getCampaignRow(db, campaign.id) };
    },
  });
  // Consequential: changing a committed budget → approval engine.
  kit.route({
    method: 'POST',
    path: '/campaigns/:id/budget',
    params: idParams,
    body: z.object({ newBudget: money, reason: z.string().trim().min(5).max(1000) }),
    async handler({ db, actor, company, params, body }) {
      const campaign = await getCampaignRow(db, params.id);
      const res = await requestAction(db, actor, await buildBudgetProposal(db, company, campaign, body.newBudget, body.reason));
      return { ...res, campaign: await getCampaignRow(db, campaign.id) };
    },
  });
  for (const [path, status] of [['pause', 'paused'], ['complete', 'completed']] as const) {
    // Pausing or completing never commits spend → direct status change.
    kit.route({
      method: 'POST',
      path: `/campaigns/:id/${path}`,
      params: idParams,
      async handler({ db, actor, params }) {
        const row = await setCampaignStatus(db, params.id, status);
        await audit(db, actor, { action: `marketing.campaign.${status}`, entityType: 'mkt_campaign', entityId: row.id, summary: `Campaign ${status}: ${row.name}` });
        return row;
      },
    });
  }

  // ---------------- content calendar ----------------
  kit.route({
    method: 'GET',
    path: '/posts',
    roles: ROLE_SETS.staff,
    query: z.object({ status: z.enum(['draft', 'pending_approval', 'approved', 'published']).optional(), from: isoDate.optional(), to: isoDate.optional() }),
    handler: ({ db, query }) => listPosts(db, query),
  });
  kit.route({
    method: 'POST',
    path: '/posts',
    roles: ROLE_SETS.staff,
    body: postInput,
    async handler({ db, actor, body }) {
      const row = await createPost(db, actor.userId, body);
      await audit(db, actor, { action: 'marketing.post.create', entityType: 'mkt_post', entityId: row.id, summary: `Draft ${row.channel} post created` });
      return row;
    },
  });
  kit.route({ method: 'GET', path: '/posts/:id', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, params }) => getPost(db, params.id) });
  kit.route({
    method: 'PATCH',
    path: '/posts/:id',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: postInput.partial(),
    async handler({ db, actor, params, body }) {
      const row = await updatePost(db, params.id, body);
      await audit(db, actor, { action: 'marketing.post.update', entityType: 'mkt_post', entityId: row.id, summary: 'Draft post edited' });
      return row;
    },
  });
  kit.route({
    method: 'DELETE',
    path: '/posts/:id',
    params: idParams,
    async handler({ db, actor, params }) {
      const row = await deletePost(db, params.id);
      await audit(db, actor, { action: 'marketing.post.delete', entityType: 'mkt_post', entityId: row.id, summary: 'Draft post deleted' });
      return { ok: true };
    },
  });
  // Consequential: publishing → approval engine. Executing only marks the post "approved — publish manually".
  kit.route({
    method: 'POST',
    path: '/posts/:id/submit',
    roles: ROLE_SETS.staff,
    params: idParams,
    async handler({ db, actor, params }) {
      const post = await getPost(db, params.id);
      const res = await requestAction(db, actor, buildPublishProposal(post));
      if (!res.executed && ['pending', 'approved'].includes(res.approval.status)) await markPostPending(db, post.id, res.approval.id);
      return { ...res, post: await getPost(db, post.id) };
    },
  });
  kit.route({
    method: 'POST',
    path: '/posts/:id/mark-published',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: z.object({ publicUrl: z.union([z.url({ protocol: /^https?$/ }), z.literal('').transform(() => null), z.null()]).optional(), publishedAt: z.string().max(40).optional() }),
    async handler({ db, actor, params, body }) {
      const row = await markPostPublished(db, actor.userId, params.id, body);
      await audit(db, actor, { action: 'marketing.post.mark_published', entityType: 'mkt_post', entityId: row.id, summary: `Post recorded as published by ${actor.name ?? 'a user'}${row.published_url ? ` at ${row.published_url}` : ''}` });
      return row;
    },
  });

  // ---------------- metrics ----------------
  kit.route({
    method: 'GET',
    path: '/metrics',
    roles: ROLE_SETS.staff,
    query: z.object({ from: isoDate.optional(), to: isoDate.optional(), channel: channel.optional(), campaignId: z.uuid().optional() }),
    handler: ({ db, query }) => listMetrics(db, query),
  });
  kit.route({
    method: 'POST',
    path: '/metrics',
    body: metricInput,
    async handler({ db, actor, body }) {
      const row = await recordMetric(db, actor.userId, body);
      await audit(db, actor, { action: 'marketing.metric.record', entityType: 'mkt_metric', entityId: row.id, summary: `Metrics entered manually for ${row.channel} on ${row.metric_date}` });
      return row;
    },
  });
  kit.route({
    method: 'DELETE',
    path: '/metrics/:id',
    params: idParams,
    async handler({ db, actor, params }) {
      const row = await deleteMetric(db, params.id);
      await audit(db, actor, { action: 'marketing.metric.delete', entityType: 'mkt_metric', entityId: row.id, summary: `Metric row deleted (${row.channel}, ${row.metric_date})` });
      return { ok: true };
    },
  });
  kit.route({ method: 'GET', path: '/metrics/imports', roles: ROLE_SETS.staff, handler: ({ db }) => listImports(db) });
  kit.route({
    method: 'POST',
    path: '/metrics/import',
    upload: true,
    async handler({ db, actor, file }) {
      if (!file || file.data.length === 0) throw badRequest('Attach a CSV file in the "file" field');
      const res = await importMetricsCsv(db, actor.userId, file.data.toString('utf8'), file.filename);
      await audit(db, actor, { action: 'marketing.metric.import', entityType: 'mkt_metric_import', summary: `CSV import ${file.filename}: ${res.imported} new, ${res.replaced} replaced, ${res.skipped} skipped`, data: { batch: res.batch } });
      return res;
    },
  });
  kit.route({
    method: 'POST',
    path: '/metrics/import-text',
    body: z.object({ csv: z.string().min(5).max(2_000_000) }),
    async handler({ db, actor, body }) {
      const res = await importMetricsCsv(db, actor.userId, body.csv);
      await audit(db, actor, { action: 'marketing.metric.import', entityType: 'mkt_metric_import', summary: `Pasted CSV import: ${res.imported} new, ${res.replaced} replaced, ${res.skipped} skipped`, data: { batch: res.batch } });
      return res;
    },
  });

  // ---------------- reports (computed from recorded rows only) ----------------
  kit.route({ method: 'GET', path: '/reports/campaigns', roles: ROLE_SETS.staff, query: periodQuery, handler: ({ db, company, query }) => { const r = range(company.today, query); return campaignReport(db, r.from, r.to); } });
  kit.route({ method: 'GET', path: '/reports/channels', roles: ROLE_SETS.staff, query: periodQuery, handler: ({ db, company, query }) => { const r = range(company.today, query); return channelReport(db, r.from, r.to); } });
  kit.route({ method: 'GET', path: '/reports/best-campaign', roles: ROLE_SETS.staff, query: periodQuery, handler: ({ db, company, query }) => { const r = range(company.today, query); return bestCampaign(db, r.from, r.to); } });
  kit.route({
    method: 'GET',
    path: '/reports/channel-views',
    roles: ROLE_SETS.staff,
    query: periodQuery.extend({ channel }),
    handler: ({ db, company, query }) => {
      const r = range(company.today, query, 6);
      return channelViews(db, query.channel, r.from, r.to);
    },
  });
  kit.route({
    method: 'GET',
    path: '/reports/spend',
    roles: ROLE_SETS.staff,
    query: periodQuery,
    handler: ({ db, company, query }) => {
      const from = query.from ?? startOfMonth(company.today);
      const to = query.to ?? company.today;
      if (to < from) throw badRequest('"to" cannot be before "from"');
      return spendSummary(db, from, to);
    },
  });

  // ---------------- UTM links ----------------
  kit.route({ method: 'POST', path: '/utm/build', roles: ROLE_SETS.staff, body: utmInput, handler: async ({ body }) => ({ url: buildUtmUrl(body) }) });
  kit.route({ method: 'GET', path: '/utm-links', roles: ROLE_SETS.staff, handler: ({ db }) => listUtmLinks(db) });
  kit.route({
    method: 'POST',
    path: '/utm-links',
    roles: ROLE_SETS.staff,
    body: utmInput.extend({ label: optText(200), campaignId: nullableId }),
    async handler({ db, actor, body }) {
      const row = await saveUtmLink(db, actor.userId, body);
      await audit(db, actor, { action: 'marketing.utm_link.create', entityType: 'mkt_utm_link', entityId: row.id, summary: `UTM link saved: ${row.full_url}` });
      return row;
    },
  });
  kit.route({
    method: 'DELETE',
    path: '/utm-links/:id',
    params: idParams,
    async handler({ db, actor, params }) {
      const n = await db.exec('DELETE FROM mkt_utm_links WHERE id = $1', [params.id]);
      if (!n) throw notFound('UTM link');
      await audit(db, actor, { action: 'marketing.utm_link.delete', entityType: 'mkt_utm_link', entityId: params.id, summary: 'UTM link deleted' });
      return { ok: true };
    },
  });

  // ---------------- audience personas ----------------
  kit.route({ method: 'GET', path: '/personas', roles: ROLE_SETS.staff, handler: ({ db }) => listPersonas(db) });
  kit.route({
    method: 'POST',
    path: '/personas',
    body: personaInput,
    async handler({ db, actor, body }) {
      const row = await createPersona(db, actor.userId, body);
      await audit(db, actor, { action: 'marketing.persona.create', entityType: 'mkt_persona', entityId: row.id, summary: `Persona added: ${row.name}` });
      return row;
    },
  });
  kit.route({
    method: 'PATCH',
    path: '/personas/:id',
    params: idParams,
    body: personaInput.partial(),
    async handler({ db, actor, params, body }) {
      const row = await updatePersona(db, params.id, body);
      await audit(db, actor, { action: 'marketing.persona.update', entityType: 'mkt_persona', entityId: row.id, summary: `Persona updated: ${row.name}` });
      return row;
    },
  });
  kit.route({
    method: 'DELETE',
    path: '/personas/:id',
    params: idParams,
    async handler({ db, actor, params }) {
      const n = await db.exec('DELETE FROM mkt_personas WHERE id = $1', [params.id]);
      if (!n) throw notFound('Persona');
      await audit(db, actor, { action: 'marketing.persona.delete', entityType: 'mkt_persona', entityId: params.id, summary: 'Persona deleted' });
      return { ok: true };
    },
  });
}
