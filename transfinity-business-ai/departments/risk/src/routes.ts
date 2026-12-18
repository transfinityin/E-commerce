import { z } from 'zod';
import { ROLE_SETS, badRequest, conflict } from '@transfinity/shared';
import { audit } from '@transfinity/database';
import { requestAction } from '@transfinity/approval-engine';
import { idParams, type RouteKit } from '@transfinity/department-kit';
import { acceptProposal, outreachProposal } from './agent';
import {
  HIGH_RISK_SCORE,
  NCR_STATUSES,
  OPP_STAGES,
  RISK_STATUSES,
  acceptInput,
  checkInput,
  ncrInput,
  ncrPatch,
  ncrVerifyInput,
  opportunityInput,
  opportunityPatch,
  outreachInput,
  riskInput,
  riskPatch,
  settingsInput,
} from './schemas';
import {
  acceptLowRisk,
  createCheck,
  createNcr,
  createOpportunity,
  defectRateByMonth,
  deleteCheck,
  getNcr,
  getOpportunity,
  getOpportunityDetail,
  getRisk,
  getRiskDetail,
  getSettings,
  listChecks,
  listNcrs,
  listOpportunities,
  listOutreach,
  listRisks,
  overview,
  registerRisk,
  saveSettings,
  updateNcr,
  updateOpportunity,
  updateRisk,
  verifyNcr,
} from './service';

const blank = (v: unknown) => (v === '' ? undefined : v);

export function routes(kit: RouteKit): void {
  kit.route({ method: 'GET', path: '/summary', handler: async ({ db, company }) => ({ ...(await overview(db, company.today)), settings: await getSettings(db), highRiskScore: HIGH_RISK_SCORE }) });
  kit.route({ method: 'GET', path: '/settings', handler: ({ db }) => getSettings(db) });
  kit.route({
    method: 'PUT',
    path: '/settings',
    roles: ROLE_SETS.admins,
    body: settingsInput,
    async handler({ db, actor, body }) {
      const settings = await saveSettings(db, body);
      await audit(db, actor, { action: 'risk.settings.updated', entityType: 'department', entityId: 'risk', summary: `Quality alert settings: threshold ${settings.defectThresholdPct}%, minimum sample ${settings.defectMinSample}` });
      return settings;
    },
  });

  // ---------------- risk register ----------------
  kit.route({
    method: 'GET',
    path: '/risks',
    query: z.object({ status: z.preprocess(blank, z.enum(RISK_STATUSES).optional()), minScore: z.preprocess(blank, z.coerce.number().int().min(1).max(25).optional()) }),
    handler: ({ db, company, query }) => listRisks(db, company.today, query),
  });
  kit.route({
    method: 'POST',
    path: '/risks',
    body: riskInput,
    async handler({ db, actor, company, body }) {
      const { risk, duplicate } = await registerRisk(db, actor, body);
      if (duplicate) throw conflict(`"${risk.title}" is already in the register under ${risk.category} (status ${risk.status}). Update that entry instead.`);
      return getRisk(db, company.today, risk.id);
    },
  });
  kit.route({ method: 'GET', path: '/risks/:id', params: idParams, handler: ({ db, company, params }) => getRiskDetail(db, company.today, params.id) });
  kit.route({ method: 'PATCH', path: '/risks/:id', params: idParams, body: riskPatch, handler: ({ db, actor, company, params, body }) => updateRisk(db, actor, company.today, params.id, body) });
  // Accepting a high risk is a Founder decision → approval engine. Lower risks are an internal status change.
  kit.route({
    method: 'POST',
    path: '/risks/:id/accept',
    params: idParams,
    body: acceptInput,
    async handler({ db, actor, company, params, body }) {
      const risk = await getRisk(db, company.today, params.id);
      if (risk.status === 'accepted' || risk.status === 'closed') throw conflict(`This risk is already ${risk.status}`);
      if (risk.score < HIGH_RISK_SCORE) return { approval: null, executed: true, founderDecisionNeeded: false, risk: await acceptLowRisk(db, actor, company.today, params.id, body) };
      if (risk.acceptance_pending) throw conflict('An acceptance request for this risk is already waiting for the Founder');
      const out = await requestAction(db, actor, acceptProposal(risk, body.rationale, body.reviewDate));
      return { ...out, founderDecisionNeeded: true };
    },
  });

  // ---------------- quality ----------------
  kit.route({
    method: 'GET',
    path: '/quality/checks',
    roles: ROLE_SETS.staff,
    query: z.object({ from: z.preprocess(blank, z.iso.date().optional()), to: z.preprocess(blank, z.iso.date().optional()), result: z.preprocess(blank, z.enum(['pass', 'fail']).optional()) }),
    handler: ({ db, query }) => listChecks(db, query),
  });
  kit.route({ method: 'POST', path: '/quality/checks', roles: ROLE_SETS.staff, body: checkInput, handler: ({ db, actor, company, body }) => createCheck(db, actor, company.today, body) });
  kit.route({
    method: 'DELETE',
    path: '/quality/checks/:id',
    params: idParams,
    async handler({ db, actor, params }) {
      await deleteCheck(db, actor, params.id);
      return { ok: true };
    },
  });
  kit.route({
    method: 'GET',
    path: '/quality/defect-rate',
    roles: ROLE_SETS.staff,
    query: z.object({ months: z.preprocess(blank, z.coerce.number().int().min(1).max(36).optional()) }),
    handler: ({ db, company, query }) => defectRateByMonth(db, company.today, query.months ?? 6),
  });
  kit.route({
    method: 'GET',
    path: '/quality/ncrs',
    roles: ROLE_SETS.staff,
    query: z.object({ status: z.preprocess(blank, z.enum(NCR_STATUSES).optional()) }),
    handler: ({ db, company, query }) => listNcrs(db, company.today, query.status),
  });
  kit.route({ method: 'POST', path: '/quality/ncrs', body: ncrInput, handler: ({ db, actor, company, body }) => createNcr(db, actor, company.today, body) });
  kit.route({ method: 'GET', path: '/quality/ncrs/:id', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, company, params }) => getNcr(db, company.today, params.id) });
  kit.route({ method: 'PATCH', path: '/quality/ncrs/:id', params: idParams, body: ncrPatch, handler: ({ db, actor, company, params, body }) => updateNcr(db, actor, company.today, params.id, body) });
  kit.route({ method: 'POST', path: '/quality/ncrs/:id/verify', params: idParams, body: ncrVerifyInput, handler: ({ db, actor, company, params, body }) => verifyNcr(db, actor, company.today, params.id, body) });

  // ---------------- business development ----------------
  kit.route({
    method: 'GET',
    path: '/opportunities',
    query: z.object({ stage: z.preprocess(blank, z.enum(OPP_STAGES).optional()), open: z.preprocess((v) => (v === 'true' ? true : v === 'false' || v === '' ? undefined : v), z.boolean().optional()) }),
    handler: ({ db, query }) => listOpportunities(db, query),
  });
  kit.route({ method: 'POST', path: '/opportunities', body: opportunityInput, handler: ({ db, actor, body }) => createOpportunity(db, actor, body) });
  kit.route({ method: 'GET', path: '/opportunities/:id', params: idParams, handler: ({ db, params }) => getOpportunityDetail(db, params.id) });
  kit.route({ method: 'PATCH', path: '/opportunities/:id', params: idParams, body: opportunityPatch, handler: ({ db, actor, params, body }) => updateOpportunity(db, actor, params.id, body) });
  // A message to an outside organisation → approval engine. Nothing is sent for anyone but the Founder until approved.
  kit.route({
    method: 'POST',
    path: '/opportunities/:id/outreach',
    params: idParams,
    body: outreachInput,
    async handler({ db, actor, params, body }) {
      const opp = await getOpportunity(db, params.id);
      const to = body.to ?? (body.channel === 'email' ? opp.contact_email : opp.contact_phone);
      if (!to) throw badRequest(`No ${body.channel === 'email' ? 'email address' : 'phone number'} is recorded for ${opp.organisation}. Add it to the opportunity or enter it here.`);
      if (body.channel === 'email' && !z.email().safeParse(to).success) throw badRequest('Enter a valid email address');
      if (body.channel === 'whatsapp' && !/^\+?[0-9][0-9 -]{6,18}$/.test(to)) throw badRequest('Enter a valid phone number with country code');
      return requestAction(db, actor, outreachProposal(opp, { channel: body.channel, to, toName: body.toName ?? opp.contact_name ?? undefined, subject: body.subject, body: body.body }));
    },
  });
  kit.route({ method: 'GET', path: '/outreach', handler: ({ db }) => listOutreach(db) });
}
