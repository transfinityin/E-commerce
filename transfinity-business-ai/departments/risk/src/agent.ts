import { z } from 'zod';
import { addDays, formatMoney, startOfMonth, type DepartmentSnapshot, type EvidenceRef } from '@transfinity/shared';
import { queueOutboundMessage, verifyOutboundMessages, type ActionHandler } from '@transfinity/approval-engine';
import type { AgentTool, Analyzer, InsightInput, RequestHandler, RuleIntent, SnapshotProvider } from '@transfinity/ai-core';
import { HIGH_RISK_SCORE, acceptRiskPayload, partnerOutreachPayload, registerRiskRequest } from './schemas';
import { STALE_OPPORTUNITY_DAYS, getOpportunity, getRisk, getSettings, listOpportunities, overview, qualityTotals, registerRisk, topRisks } from './service';

const rec = (label: string, ref: string): EvidenceRef => ({ kind: 'record', label, ref, verified: true });
const NO_RISKS_GAP = 'No risks are recorded. Add them in BD, Quality & Risk → Risk register.';
const NO_CHECKS_GAP = 'No quality checks are recorded for this period. Record inspections in BD, Quality & Risk → Quality checks.';
const NO_OPPS_GAP = 'No partnership or business-development opportunities are recorded. Add them in BD, Quality & Risk → Opportunities.';

// ------------------------------------------------------------ tools ------------------------------------------------------------

export const tools: AgentTool[] = [
  {
    name: 'risk.get_top_risks',
    department: 'risk',
    kind: 'read',
    description: 'Live risks from the risk register ranked by score (likelihood x impact), with mitigation plan, owner, review date and status.',
    input: z.object({ limit: z.number().int().min(1).max(25).optional() }),
    async run(ctx, input) {
      const { risks, total } = await topRisks(ctx.db, ctx.company.today, input.limit ?? 5);
      return {
        data: {
          total,
          risks: risks.map((r) => ({
            id: r.id, title: r.title, category: r.category, likelihood: r.likelihood, impact: r.impact, score: r.score, level: r.level, status: r.status,
            hasMitigation: r.has_mitigation, mitigationPlan: r.mitigation_plan, owner: r.owner, reviewDate: r.review_date, reviewOverdue: r.review_overdue,
            sourceDepartment: r.source_department, acceptancePending: r.acceptance_pending,
          })),
        },
        summary: `${total} live risk(s); top score ${risks[0]?.score ?? 'n/a'}`,
        evidence: total ? [rec('Risk register', `risk_risks:status<>closed:top${risks.length}`)] : [],
        dataGaps: total ? [] : [NO_RISKS_GAP],
      };
    },
  },
  {
    name: 'risk.get_quality_summary',
    department: 'risk',
    kind: 'read',
    description: 'Quality figures computed from inspection records for a period (default: this month to date): checks, units inspected, defects, defect rate, failed checks, open non-conformances and overdue corrective actions.',
    input: z.object({ from: z.iso.date().optional(), to: z.iso.date().optional() }),
    async run(ctx, input) {
      const to = input.to ?? ctx.company.today;
      const from = input.from ?? startOfMonth(to);
      const totals = await qualityTotals(ctx.db, from, to);
      const o = await overview(ctx.db, ctx.company.today);
      const settings = await getSettings(ctx.db);
      return {
        data: { ...totals, openNonConformances: o.openNcrs, overdueCorrectiveActions: o.capaOverdue, thresholdPct: settings.defectThresholdPct, minSample: settings.defectMinSample },
        summary: totals.checks ? `${totals.checks} check(s), defect rate ${totals.defectRatePct}%` : 'No quality checks in the period',
        evidence: totals.checks ? [rec('Quality inspection records', `risk_quality_checks:${from}..${to}`)] : [],
        dataGaps: totals.checks ? [] : [NO_CHECKS_GAP],
      };
    },
  },
  {
    name: 'risk.get_opportunities',
    department: 'risk',
    kind: 'read',
    description: 'Open partnership / business-development opportunities with stage, estimated value (a team estimate), next step and whether they are stale.',
    input: z.object({ includeClosed: z.boolean().optional() }),
    async run(ctx, input) {
      const rows = await listOpportunities(ctx.db, { open: !input.includeClosed });
      const any = rows.length > 0 || (await ctx.db.one<{ n: number }>('SELECT count(*)::int AS n FROM risk_opportunities')).n > 0;
      return {
        data: rows.map((o) => ({
          id: o.id, organisation: o.organisation, type: o.opp_type, stage: o.stage, estimatedValue: o.estimated_value, nextStep: o.next_step, nextStepDate: o.next_step_date,
          owner: o.owner, needsNextStep: o.needs_next_step, stale: o.stale, outreachPending: o.outreach_pending,
        })),
        summary: `${rows.length} opportunit${rows.length === 1 ? 'y' : 'ies'}`,
        evidence: rows.length ? [rec('Opportunity pipeline', `risk_opportunities:${input.includeClosed ? 'all' : 'open'}`)] : [],
        dataGaps: any ? [] : [NO_OPPS_GAP],
      };
    },
  },
  {
    name: 'risk.register_risk',
    department: 'risk',
    kind: 'draft',
    description: 'Add a risk to the internal risk register (idempotent on title + category while the risk is not closed). An internal record only — it does not accept, mitigate or communicate anything.',
    input: z.object({
      title: z.string().min(3).max(200),
      description: z.string().max(4000).optional(),
      category: z.string().min(1).max(60),
      likelihood: z.number().int().min(1).max(5),
      impact: z.number().int().min(1).max(5),
      mitigationPlan: z.string().max(4000).optional(),
    }),
    async run(ctx, input) {
      const { risk, duplicate } = await registerRisk(ctx.db, { kind: 'agent', agentId: ctx.agent, runId: ctx.runId }, input, ctx.agent);
      return {
        data: { riskId: risk.id, duplicate, score: risk.score },
        summary: duplicate ? 'This risk is already in the register' : `Risk registered with score ${risk.score}`,
        evidence: [rec(`Risk: ${risk.title}`, `risk_risks:${risk.id}`)],
      };
    },
  },
  {
    name: 'risk.propose_accept_risk',
    department: 'risk',
    kind: 'propose',
    description: `Ask the Founder to accept a high risk (score ${HIGH_RISK_SCORE} or more) instead of mitigating it further. Nothing changes until the Founder approves.`,
    input: z.object({ riskId: z.uuid(), rationale: z.string().min(5).max(2000), reviewDate: z.iso.date().optional() }),
    async run(ctx, input) {
      const risk = await getRisk(ctx.db, ctx.company.today, input.riskId);
      if (risk.score < HIGH_RISK_SCORE) return { data: { needed: false, score: risk.score }, summary: `This risk scores ${risk.score}, below ${HIGH_RISK_SCORE}: it can be accepted in the register without a Founder decision.` };
      if (risk.status === 'accepted' || risk.status === 'closed') return { data: { needed: false, status: risk.status }, summary: `This risk is already ${risk.status}.` };
      if (risk.acceptance_pending) return { data: { needed: false, pending: true }, summary: 'An acceptance request for this risk is already waiting for the Founder.' };
      const approval = await ctx.propose(acceptProposal(risk, input.rationale, input.reviewDate));
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Approval requested from the Founder', proposals: [approval] };
    },
  },
  {
    name: 'risk.propose_partner_outreach',
    department: 'risk',
    kind: 'propose',
    description: 'Ask the Founder to approve sending an email or WhatsApp message to a prospective partner in the opportunity pipeline. Nothing is sent until the Founder approves.',
    input: z.object({ opportunityId: z.uuid(), channel: z.enum(['email', 'whatsapp']), to: z.string().min(3).max(200).optional(), subject: z.string().max(200).optional(), body: z.string().min(5).max(5000) }),
    async run(ctx, input) {
      const opp = await getOpportunity(ctx.db, input.opportunityId);
      const to = input.to ?? (input.channel === 'email' ? opp.contact_email : opp.contact_phone);
      if (!to) return { data: { proposed: false }, summary: 'No contact address is recorded for this opportunity.', dataGaps: [`Add the contact ${input.channel === 'email' ? 'email' : 'phone number'} for ${opp.organisation} in BD, Quality & Risk → Opportunities.`] };
      const approval = await ctx.propose(outreachProposal(opp, { channel: input.channel, to, toName: opp.contact_name ?? undefined, subject: input.subject, body: input.body }));
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Approval requested from the Founder', proposals: [approval] };
    },
  },
];

// ------------------------------------------------------------ proposals ------------------------------------------------------------

export function acceptProposal(risk: Record<string, any>, rationale: string, reviewDate?: string) {
  return {
    actionType: 'risk.accept_risk',
    title: `Accept high risk: ${risk.title}`,
    summary:
      `Risk "${risk.title}" (${risk.category}) is rated likelihood ${risk.likelihood} × impact ${risk.impact} = ${risk.score}.\n` +
      `Mitigation plan on record: ${risk.mitigation_plan?.trim() ? risk.mitigation_plan : 'none'}.\n` +
      `Reason given for accepting it: ${rationale}${reviewDate ? `\nNext review: ${reviewDate}` : ''}`,
    payload: { riskId: risk.id, score: risk.score, rationale, ...(reviewDate ? { reviewDate } : {}) },
    evidence: [rec(`Risk register entry: ${risk.title}`, `risk_risks:${risk.id}`)],
    benefits: ['No further mitigation effort or cost is spent on this risk.'],
    risks: [`The company knowingly carries a risk rated ${risk.score} out of 25. If it happens, the recorded impact is ${risk.impact} out of 5.`],
    relatedType: 'risk_risk',
    relatedId: risk.id,
  };
}

export function outreachProposal(opp: Record<string, any>, msg: { channel: 'email' | 'whatsapp'; to: string; toName?: string; subject?: string; body: string }) {
  return {
    actionType: 'risk.send_partner_outreach',
    title: `Send ${msg.channel} to ${opp.organisation} (prospective ${opp.opp_type})`,
    summary: `To: ${msg.toName ? `${msg.toName} ` : ''}<${msg.to}>${msg.subject ? `\nSubject: ${msg.subject}` : ''}\n\n${msg.body}`,
    payload: { opportunityId: opp.id, channel: msg.channel, to: msg.to, ...(msg.toName ? { toName: msg.toName } : {}), ...(msg.subject ? { subject: msg.subject } : {}), body: msg.body },
    evidence: [rec(`Opportunity: ${opp.organisation} (${opp.stage})`, `risk_opportunities:${opp.id}`)],
    benefits: [`Moves the ${opp.opp_type} opportunity with ${opp.organisation} forward.`],
    risks: ['The message is sent in the company name to an outside organisation and cannot be recalled once delivered.'],
    relatedType: 'risk_opportunity',
    relatedId: opp.id,
  };
}

// ------------------------------------------------------------ actions ------------------------------------------------------------

export const actions: ActionHandler[] = [
  {
    type: 'risk.accept_risk',
    department: 'risk',
    title: 'Accept a high risk',
    description: `Record the Founder's decision to accept a risk rated ${HIGH_RISK_SCORE} or more (likelihood x impact) without further mitigation.`,
    riskLevel: 'high',
    payload: acceptRiskPayload,
    async execute({ db, approval, payload }) {
      const risk = await db.maybeOne<any>('SELECT id, title, score, status, review_date FROM risk_risks WHERE id = $1 FOR UPDATE', [payload.riskId]);
      if (!risk) throw new Error('The risk no longer exists');
      if (risk.status === 'closed' || risk.status === 'accepted') throw new Error(`The risk is already ${risk.status}`);
      if (risk.score !== payload.score) throw new Error(`The risk was re-rated after this request was made (was ${payload.score}, now ${risk.score}). Request acceptance again for the new rating.`);
      const acceptance = await db.insert('risk_acceptances', { risk_id: risk.id, approval_id: approval.id, score: risk.score, rationale: payload.rationale, review_date: payload.reviewDate ?? null });
      await db.update('risk_risks', risk.id, { status: 'accepted', acceptance_approval_id: approval.id, accepted_at: new Date(), review_date: payload.reviewDate ?? risk.review_date });
      return { riskId: risk.id, acceptanceId: acceptance.id, score: risk.score };
    },
    async verify({ db, approval, result }) {
      const row = await db.maybeOne('SELECT 1 FROM risk_risks r JOIN risk_acceptances x ON x.risk_id = r.id WHERE r.id = $1 AND r.status = $2 AND x.approval_id = $3', [result.riskId, 'accepted', approval.id]);
      return { verified: Boolean(row), details: row ? 'The risk is marked accepted and the decision is recorded against this approval.' : 'The acceptance record was not found.' };
    },
  } satisfies ActionHandler<z.infer<typeof acceptRiskPayload>>,
  {
    type: 'risk.send_partner_outreach',
    department: 'risk',
    title: 'Send outreach to a prospective partner',
    description: 'Send one email or WhatsApp message to a prospective partner organisation from the opportunity pipeline.',
    riskLevel: 'medium',
    payload: partnerOutreachPayload,
    async execute({ db, approval, payload }) {
      const opp = await db.maybeOne<any>('SELECT id, organisation, stage FROM risk_opportunities WHERE id = $1', [payload.opportunityId]);
      if (!opp) throw new Error('The opportunity no longer exists');
      const { messageId } = await queueOutboundMessage(db, approval, {
        channel: payload.channel, to: payload.to, toName: payload.toName, subject: payload.subject, body: payload.body, relatedType: 'risk_opportunity', relatedId: opp.id,
      });
      const row = await db.insert('risk_outreach', {
        opportunity_id: opp.id, approval_id: approval.id, channel: payload.channel, to_address: payload.to, to_name: payload.toName ?? null,
        subject: payload.subject ?? null, body: payload.body, message_id: messageId,
      });
      await db.update('risk_opportunities', opp.id, { last_activity_at: new Date(), ...(opp.stage === 'identified' ? { stage: 'contacted' } : {}) });
      return { outreachId: row.id, messageId, opportunityId: opp.id, channel: payload.channel, to: payload.to };
    },
    verify: ({ db, approval }) => verifyOutboundMessages(db, approval.id, 1),
  } satisfies ActionHandler<z.infer<typeof partnerOutreachPayload>>,
];

// ------------------------------------------------------------ orchestration requests ------------------------------------------------------------

export const requests: Record<string, RequestHandler> = {
  /** Any department can raise a risk through the AI CEO orchestration layer. */
  register_risk: async ({ db, from, payload }) => {
    const input = registerRiskRequest.parse(payload);
    const { risk, duplicate } = await registerRisk(db, { kind: 'agent', agentId: from }, input, from);
    return { response: { riskId: risk.id, duplicate }, evidence: [rec(`Risk: ${risk.title}`, `risk_risks:${risk.id}`)] };
  },
};

// ------------------------------------------------------------ rule intents ------------------------------------------------------------

export const intents: RuleIntent[] = [
  {
    id: 'risk.top_risks',
    department: 'risk',
    description: 'The highest-rated risks in the risk register',
    examples: ['What are our top risks?', 'நமது முக்கிய இடர்கள் என்ன?'],
    match: [['risk', 'இடர்', 'ஆபத்து', 'அபாய']],
    boost: ['top', 'biggest', 'main', 'register', 'முக்கிய', 'முதன்மை'],
    async handle(ctx) {
      const res = await ctx.callTool<{ total: number; risks: any[] }>('risk.get_top_risks', { limit: 5 });
      const { total, risks } = res.data;
      const ta = ctx.lang === 'ta';
      if (total === 0) {
        return {
          answer: ta
            ? 'இடர் பதிவேட்டில் இதுவரை எந்த இடரும் பதிவு செய்யப்படவில்லை; எனவே எதையும் வரிசைப்படுத்த முடியாது. BD, தரம் & இடர் → இடர் பதிவேடு பகுதியில் சேர்க்கவும்.'
            : 'No risks are recorded in the risk register yet, so there is nothing I can rank. Add them in BD, Quality & Risk → Risk register.',
        };
      }
      const lines = risks.map(
        (r) => `• ${r.title} — ${ta ? 'மதிப்பெண்' : 'score'} ${r.score} (L${r.likelihood} × I${r.impact}), ${r.category}, ${r.status}` +
          (r.hasMitigation ? '' : ta ? ' — தணிப்புத் திட்டம் இல்லை' : ' — no mitigation plan') + (r.reviewOverdue ? (ta ? ' — மறுஆய்வு தாமதம்' : ' — review overdue') : ''),
      );
      const head = ta
        ? `மதிப்பெண் (நிகழ்தகவு × தாக்கம்) அடிப்படையில் முதன்மையான ${risks.length} இடர்(கள்) (மொத்தம் ${total}):`
        : `Top ${risks.length} of ${total} live risk(s) by score (likelihood × impact, out of 25):`;
      const recs = risks.filter((r) => r.score >= HIGH_RISK_SCORE && !r.hasMitigation).map((r) => `Write a mitigation plan for "${r.title}" (score ${r.score}).`);
      return { answer: `${head}\n${lines.join('\n')}`, recommendations: recs };
    },
  },
  {
    id: 'risk.quality_this_month',
    department: 'risk',
    description: 'Defect rate and inspection results for the current month',
    examples: ['How is quality this month?', 'இந்த மாதம் தரம் எப்படி உள்ளது?'],
    match: [['quality', 'defect', 'inspection', 'non-conformance', 'தரம்', 'தரத்', 'தரச்', 'குறைபாடு']],
    async handle(ctx) {
      const d = (await ctx.callTool<any>('risk.get_quality_summary')).data;
      const ta = ctx.lang === 'ta';
      if (d.checks === 0) {
        const extra = d.openNonConformances ? (ta ? ` திறந்த இணக்கமின்மைகள்: ${d.openNonConformances}.` : ` Open non-conformances on record: ${d.openNonConformances}.`) : '';
        return {
          answer:
            (ta
              ? `இந்த மாதத்திற்கு (${d.from} முதல் ${d.to} வரை) தரச் சோதனைகள் எதுவும் பதிவாகவில்லை; எனவே குறைபாடு விகிதத்தைக் கூற முடியாது. BD, தரம் & இடர் → தரச் சோதனைகள் பகுதியில் பதிவு செய்யவும்.`
              : `No quality checks are recorded for this month (${d.from} to ${d.to}), so I cannot state a defect rate. Record inspections in BD, Quality & Risk → Quality checks.`) + extra,
        };
      }
      const judged = d.sample >= d.minSample;
      const verdict = !judged
        ? ta
          ? `மாதிரி அளவு ${d.minSample}-க்கும் குறைவு; எனவே இந்த விகிதத்தை வரம்புடன் (${d.thresholdPct}%) ஒப்பிடவில்லை.`
          : `Fewer than ${d.minSample} units were inspected, so I am not judging this rate against the ${d.thresholdPct}% threshold.`
        : d.defectRatePct > d.thresholdPct
          ? ta
            ? `இது உங்கள் வரம்பான ${d.thresholdPct}%-ஐ விட அதிகம்.`
            : `That is above your ${d.thresholdPct}% threshold.`
          : ta
            ? `இது உங்கள் வரம்பான ${d.thresholdPct}%-க்குள் உள்ளது.`
            : `That is within your ${d.thresholdPct}% threshold.`;
      const answer = ta
        ? `இந்த மாதத் தரம் (${d.from} முதல் ${d.to} வரை): ${d.checks} சோதனை(கள்), ${d.sample} அலகுகள் பரிசோதிக்கப்பட்டன, ${d.defects} குறைபாடு(கள்) — குறைபாடு விகிதம் ${d.defectRatePct}%. ${verdict} தோல்வியடைந்த சோதனைகள்: ${d.failed}. திறந்த இணக்கமின்மைகள்: ${d.openNonConformances}; தாமதமான திருத்த நடவடிக்கைகள்: ${d.overdueCorrectiveActions}.`
        : `Quality this month (${d.from} to ${d.to}): ${d.checks} check(s), ${d.sample} unit(s) inspected, ${d.defects} defect(s) — defect rate ${d.defectRatePct}%. ${verdict} Failed checks: ${d.failed}. Open non-conformances: ${d.openNonConformances}; overdue corrective actions: ${d.overdueCorrectiveActions}.`;
      const recs: string[] = [];
      if (judged && d.defectRatePct > d.thresholdPct) recs.push('Open a non-conformance with a corrective action for the checks that failed.');
      if (d.overdueCorrectiveActions > 0) recs.push(`Follow up the ${d.overdueCorrectiveActions} overdue corrective action(s).`);
      return { answer, recommendations: recs };
    },
  },
  {
    id: 'risk.open_opportunities',
    department: 'risk',
    description: 'Open partnership and business-development opportunities',
    examples: ['What partnership opportunities are open?', 'எந்தக் கூட்டாண்மை வாய்ப்புகள் திறந்த நிலையில் உள்ளன?'],
    match: [['partner', 'business development', 'alliance', 'collaborat', 'கூட்டாண்', 'கூட்டாளி', 'வணிக மேம்பாட்டு', 'வணிக மேம்பாடு']],
    boost: ['opportunit', 'open', 'pipeline', 'வாய்ப்பு'],
    async handle(ctx) {
      const rows = (await ctx.callTool<any[]>('risk.get_opportunities')).data;
      const ta = ctx.lang === 'ta';
      if (rows.length === 0) {
        return {
          answer: ta
            ? 'கூட்டாண்மை / வணிக மேம்பாட்டு வாய்ப்புகள் எதுவும் தற்போது திறந்த நிலையில் பதிவாகவில்லை. BD, தரம் & இடர் → வாய்ப்புகள் பகுதியில் சேர்க்கவும்.'
            : 'No partnership or business-development opportunities are open in the pipeline. Add them in BD, Quality & Risk → Opportunities.',
        };
      }
      const valued = rows.filter((o) => typeof o.estimatedValue === 'number');
      const value = valued.reduce((n, o) => n + o.estimatedValue, 0);
      const money = valued.length ? formatMoney(value, ctx.company.currency) : null;
      const head = ta
        ? `${rows.length} திறந்த வாய்ப்பு(கள்)${money ? `; பதிவு செய்யப்பட்ட மதிப்பீட்டு மதிப்பு ${money} (உங்கள் குழு உள்ளிட்ட மதிப்பீடுகள் — உறுதியான வருவாய் அல்ல)` : ''}:`
        : `${rows.length} open opportunit${rows.length === 1 ? 'y' : 'ies'}${money ? `; recorded estimated value ${money} (estimates entered by your team, not confirmed revenue)` : ''}:`;
      const lines = rows.slice(0, 10).map(
        (o) => `• ${o.organisation} — ${o.type}, ${o.stage}` +
          (o.nextStep ? `; ${ta ? 'அடுத்த படி' : 'next'}: ${o.nextStep}${o.nextStepDate ? ` (${o.nextStepDate})` : ''}` : ta ? '; அடுத்த படி இல்லை' : '; no next step') +
          (o.stale ? (ta ? `; ${STALE_OPPORTUNITY_DAYS} நாட்களாகச் செயல்பாடு இல்லை` : `; no activity for ${STALE_OPPORTUNITY_DAYS}+ days`) : ''),
      );
      const recs = rows.filter((o) => o.needsNextStep).slice(0, 5).map((o) => `Decide the next step for ${o.organisation}.`);
      return { answer: `${head}\n${lines.join('\n')}`, recommendations: recs };
    },
  },
];

// ------------------------------------------------------------ analyzers ------------------------------------------------------------

export const analyzers: Analyzer[] = [
  {
    id: 'risk.high_risk_without_mitigation',
    department: 'risk',
    description: `Open risks rated ${HIGH_RISK_SCORE} or more that have no mitigation plan.`,
    async run({ db, company }) {
      const rows = await db.query<any>(
        `SELECT id, title, category, likelihood, impact, score, source_department FROM risk_risks
         WHERE status IN ('open', 'mitigating') AND score >= ${HIGH_RISK_SCORE} AND coalesce(btrim(mitigation_plan), '') = '' ORDER BY score DESC LIMIT 10`,
      );
      return rows.map((r): InsightInput => ({
        kind: 'high_risk_without_mitigation',
        severity: r.score >= 20 ? 'critical' : 'warning',
        title: `High risk without a mitigation plan: ${r.title}`,
        detail: `Rated likelihood ${r.likelihood} × impact ${r.impact} = ${r.score} (${r.category}${r.source_department !== 'risk' ? `, raised by ${r.source_department}` : ''}). No mitigation plan is recorded.`,
        recommendation: `Write a mitigation plan and name an owner for "${r.title}", or ask the Founder to accept the risk.`,
        evidence: [rec(`Risk register entry: ${r.title}`, `risk_risks:${r.id}`)],
        dedupeKey: `risk-no-mitigation:${r.id}:${company.today.slice(0, 7)}`,
      }));
    },
  },
  {
    id: 'risk.review_overdue',
    department: 'risk',
    description: 'Live risks whose review date has passed.',
    async run({ db, company }) {
      const rows = await db.query<any>("SELECT id, title, score, status, review_date FROM risk_risks WHERE status <> 'closed' AND review_date < $1::date ORDER BY score DESC LIMIT 10", [company.today]);
      return rows.map((r): InsightInput => ({
        kind: 'risk_review_overdue',
        severity: r.score >= HIGH_RISK_SCORE ? 'warning' : 'info',
        title: `Risk review overdue: ${r.title}`,
        detail: `The review of this risk (score ${r.score}, ${r.status}) was due on ${r.review_date}.`,
        recommendation: 'Re-rate the risk, update the mitigation plan and set the next review date.',
        evidence: [rec(`Risk register entry: ${r.title}`, `risk_risks:${r.id}`)],
        dedupeKey: `risk-review-overdue:${r.id}:${r.review_date}`,
      }));
    },
  },
  {
    id: 'risk.defect_rate',
    department: 'risk',
    description: 'Defect rate over the last 30 days above the company threshold, judged only when enough units were inspected.',
    async run({ db, company }) {
      const settings = await getSettings(db);
      const from = addDays(company.today, -29);
      const t = await qualityTotals(db, from, company.today);
      if (t.defectRatePct === null || t.sample < settings.defectMinSample || t.defectRatePct <= settings.defectThresholdPct) return [];
      return [
        {
          kind: 'defect_rate_high',
          severity: t.defectRatePct > settings.defectThresholdPct * 2 ? 'critical' : 'warning',
          title: `Defect rate ${t.defectRatePct}% in the last 30 days (threshold ${settings.defectThresholdPct}%)`,
          detail: `${t.defects} defect(s) in ${t.sample} unit(s) inspected across ${t.checks} check(s) from ${from} to ${company.today}; ${t.failed} check(s) failed.`,
          recommendation: 'Record a non-conformance with root cause and corrective action for the failing items, and re-inspect after the fix.',
          evidence: [rec('Quality inspection records', `risk_quality_checks:${from}..${company.today}`), { kind: 'calculation', label: 'Defect rate = defects ÷ units inspected', ref: `${t.defects}/${t.sample}`, verified: true }],
          dedupeKey: `risk-defect-rate:${company.today.slice(0, 7)}`,
        },
      ];
    },
  },
  {
    id: 'risk.capa_overdue',
    department: 'risk',
    description: 'Corrective / preventive actions past their due date.',
    async run({ db, company }) {
      const rows = await db.query<any>("SELECT id, title, severity, owner, due_date, status FROM risk_ncrs WHERE status IN ('open', 'in_progress') AND due_date < $1::date ORDER BY due_date LIMIT 10", [company.today]);
      return rows.map((r): InsightInput => ({
        kind: 'capa_overdue',
        severity: r.severity === 'critical' ? 'critical' : 'warning',
        title: `Corrective action overdue: ${r.title}`,
        detail: `The ${r.severity} non-conformance "${r.title}" was due on ${r.due_date} and is still ${r.status}${r.owner ? ` (owner: ${r.owner})` : ' (no owner recorded)'}.`,
        recommendation: 'Agree a new date with the owner or complete and verify the corrective action.',
        evidence: [rec(`Non-conformance: ${r.title}`, `risk_ncrs:${r.id}`)],
        dedupeKey: `risk-capa-overdue:${r.id}:${r.due_date}`,
      }));
    },
  },
  {
    id: 'risk.opportunity_attention',
    department: 'risk',
    description: `Open opportunities with no next step, or with no activity for ${STALE_OPPORTUNITY_DAYS} days.`,
    async run({ db, company }) {
      const rows = (await listOpportunities(db, { open: true })).filter((o) => o.needs_next_step || o.stale).slice(0, 10);
      return rows.map((o): InsightInput => ({
        kind: o.stale ? 'opportunity_stale' : 'opportunity_no_next_step',
        severity: 'opportunity',
        title: o.stale ? `Opportunity going cold: ${o.organisation}` : `Opportunity has no next step: ${o.organisation}`,
        detail:
          `${o.organisation} (${o.opp_type}, stage ${o.stage})` +
          (o.stale ? ` has had no recorded activity since ${new Date(o.last_activity_at).toISOString().slice(0, 10)}.` : ' has no next step recorded.') +
          (typeof o.estimated_value === 'number' ? ` Estimated value entered by the team: ${formatMoney(o.estimated_value, company.currency)}.` : ''),
        recommendation: 'Record the next step and date, or mark the opportunity lost / on hold.',
        evidence: [rec(`Opportunity: ${o.organisation}`, `risk_opportunities:${o.id}`)],
        dedupeKey: `risk-opp-attention:${o.id}:${company.today.slice(0, 7)}`,
      }));
    },
  },
];

// ------------------------------------------------------------ snapshot ------------------------------------------------------------

export const snapshot: SnapshotProvider = async (db, company): Promise<DepartmentSnapshot> => {
  const o = await overview(db, company.today);
  const snap: DepartmentSnapshot = { department: 'risk', metrics: [], highlights: [], dataGaps: [], evidence: [] };
  if (o.liveRisks > 0) {
    snap.metrics.push({ key: 'live_risks', label: 'Live risks', value: o.liveRisks, verified: true });
    snap.metrics.push({ key: 'high_open', label: `High risks open (score ≥ ${HIGH_RISK_SCORE})`, value: o.highOpen, verified: true });
    snap.evidence.push(rec('Risk register', 'risk_risks:status<>closed'));
    if (o.highUnmitigated) snap.highlights.push(`${o.highUnmitigated} high risk(s) have no mitigation plan.`);
    if (o.reviewsOverdue) snap.highlights.push(`${o.reviewsOverdue} risk review(s) are overdue.`);
  } else snap.dataGaps.push(NO_RISKS_GAP);
  if (o.quality30d.defectRatePct !== null) {
    snap.metrics.push({ key: 'defect_rate_30d', label: 'Defect rate (30 days)', value: o.quality30d.defectRatePct, unit: '%', verified: true });
    snap.evidence.push(rec('Quality inspection records', `risk_quality_checks:${o.quality30d.from}..${o.quality30d.to}`));
  }
  if (o.openNcrs > 0) {
    snap.metrics.push({ key: 'capa_overdue', label: 'Overdue corrective actions', value: o.capaOverdue, verified: true });
    snap.evidence.push(rec('Non-conformance records', 'risk_ncrs:status in open,in_progress'));
    if (o.capaOverdue) snap.highlights.push(`${o.capaOverdue} corrective action(s) are overdue.`);
  }
  if (o.openOpportunities > 0) {
    snap.metrics.push({ key: 'open_opportunities', label: 'Open partnership opportunities', value: o.openOpportunities, verified: true });
    snap.evidence.push(rec('Opportunity pipeline', 'risk_opportunities:open'));
    if (o.opportunitiesNeedingAttention) snap.highlights.push(`${o.opportunitiesNeedingAttention} opportunit${o.opportunitiesNeedingAttention === 1 ? 'y needs' : 'ies need'} a next step or have gone quiet.`);
  }
  return snap;
};
