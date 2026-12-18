import { z } from 'zod';
import { badRequest, conflict, notFound, type Actor, type Approval, type EvidenceRef } from '@transfinity/shared';
import { audit, json, notify, type TenantDb } from '@transfinity/database';
import { requestDepartment, type CompanyContext } from '@transfinity/ai-core';
import { deleteDocument } from '@transfinity/company-memory';
import type { ProposalInput } from '@transfinity/approval-engine';
import { parseSkills } from './scoring';
import { ACTIVE_STAGES, CAREERS_ACTOR, addApplicationEvent, money } from './common';
import { loadApplication, rescoreApplication } from './applications';
import { loadVacancy, salaryRangeText } from './vacancies';

// ------------------------------------------------------------ messages ------------------------------------------------------------

export function offerMessage(p: { candidateName: string; title: string; company: string; salaryText: string; startDate?: string | null }): string {
  return [
    `Dear ${p.candidateName},`,
    '',
    `We are pleased to offer you the position of ${p.title} at ${p.company}.`,
    `Salary: ${p.salaryText}.${p.startDate ? ` Proposed start date: ${p.startDate}.` : ''}`,
    '',
    'Please reply to this message to accept the offer or to discuss it with us.',
    '',
    'Regards,',
    p.company,
  ].join('\n');
}

/** Placeholders {name} {role} {company} {reference} are filled in per candidate when the approved rejection is executed. */
export const DEFAULT_REJECTION_TEMPLATE = [
  'Dear {name},',
  '',
  'Thank you for applying for the {role} position at {company} and for the time you gave us.',
  'After careful review by our team we will not be moving forward with your application for this role.',
  '',
  'If you believe something in your application was misunderstood or needs correcting, you can ask for a review on our careers page using your application reference {reference}. A person will look at it again.',
  '',
  'We wish you the very best.',
  '{company}',
].join('\n');

export function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(name|role|company|reference)\}/g, (_, k) => vars[k] ?? '');
}

export function inviteMessage(p: { candidateName: string; title: string; company: string; when: string; mode: string; location?: string | null; interviewer: string }): string {
  return [
    `Dear ${p.candidateName},`,
    '',
    `Thank you for applying for the ${p.title} position at ${p.company}. We would like to invite you to ${p.mode === 'in_person' ? 'an in-person' : p.mode === 'video' ? 'a video' : 'a phone'} interview.`,
    `When: ${p.when}`,
    ...(p.location ? [`Where: ${p.location}`] : []),
    `Interviewer: ${p.interviewer}`,
    '',
    'Please reply to confirm, or to ask for another time.',
    '',
    'Regards,',
    p.company,
  ].join('\n');
}

export function formatWhen(d: Date, timezone: string): string {
  return `${new Intl.DateTimeFormat('en-IN', { timeZone: timezone, dateStyle: 'full', timeStyle: 'short' }).format(d)} (${timezone})`;
}

// ------------------------------------------------------------ shortlist ------------------------------------------------------------

export interface RankedCandidate {
  rank: number;
  applicationId: string;
  reference: string;
  candidateName: string;
  stage: string;
  score: number | null;
  provisional: boolean;
  components: { key: string; label: string; weight: number; score: number | null; explanation: string }[];
  strengths: string[];
  weaknesses: string[];
  matchedSkills: string[];
  missingMustHave: string[];
  experienceYears: number | null;
  assessmentPercent: number | null;
  interviewRating: number | null;
  interviewRecommendations: string[];
  humanReviewed: boolean;
}

/** Ranked view of everyone still being considered for a vacancy, with the evidence behind each score. */
export async function buildShortlist(db: TenantDb, vacancyId: string, currency: string) {
  const v = await loadVacancy(db, vacancyId);
  const rows = await db.query<any>(
    `SELECT a.id, a.reference, c.name, a.stage, a.score, a.score_breakdown, a.experience_years, a.human_reviewed_at,
            (SELECT round(avg(r.percent), 2) FROM hr_assessment_results r WHERE r.application_id = a.id) AS assessment_percent,
            (SELECT round(avg(i.overall_rating), 2) FROM hr_interviews i WHERE i.application_id = a.id AND i.status = 'completed') AS interview_rating,
            (SELECT coalesce(array_agg(i.recommendation) FILTER (WHERE i.recommendation IS NOT NULL), '{}') FROM hr_interviews i WHERE i.application_id = a.id AND i.status = 'completed') AS interview_recs
     FROM hr_applications a JOIN hr_candidates c ON c.id = a.candidate_id
     WHERE a.vacancy_id = $1 AND a.stage = ANY($2) ORDER BY a.score DESC NULLS LAST, a.created_at`,
    [vacancyId, [...ACTIVE_STAGES, 'offered']],
  );
  const ranked: RankedCandidate[] = rows.map((r, i) => {
    const b = r.score_breakdown ?? {};
    const skills = (b.components ?? []).find((c: any) => c.key === 'skills');
    const must: any[] = skills?.mustHave ?? [];
    const nice: any[] = skills?.niceToHave ?? [];
    return {
      rank: i + 1,
      applicationId: r.id,
      reference: r.reference,
      candidateName: r.name,
      stage: r.stage,
      score: r.score,
      provisional: b.provisional ?? true,
      components: (b.components ?? []).map((c: any) => ({ key: c.key, label: c.label, weight: c.weight, score: c.score, explanation: c.explanation })),
      strengths: b.strengths ?? [],
      weaknesses: b.weaknesses ?? [],
      matchedSkills: [...must, ...nice].filter((m) => m.matched).map((m) => m.skill),
      missingMustHave: must.filter((m) => !m.matched).map((m) => m.skill),
      experienceYears: r.experience_years,
      assessmentPercent: r.assessment_percent,
      interviewRating: r.interview_rating,
      interviewRecommendations: r.interview_recs ?? [],
      humanReviewed: Boolean(r.human_reviewed_at),
    };
  });
  // Candidates grouped by the vacancy skills they showed evidence of.
  const skillGroups = [...(v.must_have ?? []), ...(v.nice_to_have ?? [])].map((skill: string) => ({
    skill,
    mustHave: (v.must_have ?? []).includes(skill),
    candidates: ranked.filter((r) => r.matchedSkills.includes(skill)).map((r) => r.candidateName),
  }));
  const counts = await db.query('SELECT stage, count(*)::int AS count FROM hr_applications WHERE vacancy_id = $1 GROUP BY stage', [vacancyId]);
  return {
    vacancy: { id: v.id, title: v.title, department: v.department, openings: v.openings, filled: v.filled, weights: v.weights, salaryRange: salaryRangeText(v, currency), status: v.status },
    ranked,
    skillGroups,
    stageCounts: counts,
    note: 'Ranking is by the transparent score built from skills, experience, assessment and interview records. It ignores name, gender, age, religion, caste, marital status, photo and address. It is an ordering for human review, not a decision.',
  };
}

export const recommendInput = z.object({
  /** How many candidates to recommend (default: the openings still unfilled). */
  top: z.coerce.number().int().min(1).max(20).optional(),
  /** Recommend exactly these applications instead of the ranking. */
  applicationIds: z.array(z.uuid()).max(20).optional(),
  offerSalary: z.preprocess((v) => (v === '' || v === undefined || v === null ? undefined : Number(v)), z.number().positive().optional()),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  channel: z.enum(['email', 'whatsapp']).optional(),
});

/**
 * Compile the shortlist report, ask Finance (through the orchestration layer) whether the
 * salary is affordable, and put one offer request per recommended candidate in front of the
 * Founder. Nothing is sent and nobody is rejected here.
 */
export async function recommendShortlist(
  db: TenantDb,
  actor: Actor,
  company: CompanyContext,
  vacancyId: string,
  opts: z.infer<typeof recommendInput>,
  propose: (input: ProposalInput) => Promise<Approval>,
  agentRunId?: string,
) {
  const v = await loadVacancy(db, vacancyId);
  if (v.status === 'closed') throw conflict('This vacancy is closed');
  const shortlist = await buildShortlist(db, vacancyId, company.currency);
  const dataGaps: string[] = [];
  const eligible = shortlist.ranked.filter((r) => r.stage !== 'offered');
  if (eligible.length === 0) {
    return { recommendationId: null, report: { ...shortlist, recommended: [], basis: 'none' }, budget: null, approvals: [] as Approval[], dataGaps: ['There are no candidates in the pipeline for this vacancy yet.'] };
  }
  const remaining = Math.max(1, v.openings - v.filled);
  const limit = opts.top ?? remaining;
  let recommended: RankedCandidate[];
  let basis: string;
  if (opts.applicationIds?.length) {
    recommended = eligible.filter((r) => opts.applicationIds!.includes(r.applicationId));
    if (recommended.length !== opts.applicationIds.length) throw badRequest('One of the selected applications is not in this vacancy\'s active pipeline');
    basis = 'Selected by the requester';
  } else {
    const human = eligible.filter((r) => r.stage === 'shortlisted');
    recommended = (human.length ? human : eligible).slice(0, limit);
    basis = human.length ? 'Candidates a team member moved to "shortlisted", ordered by score' : 'Top of the score ranking (no one has been manually shortlisted yet)';
  }
  if (recommended.some((r) => r.provisional)) dataGaps.push('Some recommended candidates have no assessment or interview result yet, so their score is provisional. Record them in HR → Assessments / Interviews.');

  const salary = opts.offerSalary ?? v.salary_min ?? v.salary_max ?? null;
  const salaryBasis = opts.offerSalary ? 'the amount given with this request' : v.salary_min !== null ? 'the bottom of the vacancy salary range' : v.salary_max !== null ? 'the top of the vacancy salary range' : null;

  // Budget check with Finance, always through the orchestration layer.
  let budget: Record<string, any> | null = null;
  let budgetEvidence: EvidenceRef[] = [];
  let budgetLine = 'Budget: not checked because no salary is set.';
  if (salary !== null) {
    const monthly = v.salary_period === 'year' ? salary / 12 : salary;
    const res = await requestDepartment(db, { from: 'hr', to: 'finance', type: 'budget_check', subject: `Salary for ${v.title}`, payload: { amount: monthly * recommended.length, purpose: `Monthly salary for ${recommended.length} new ${v.title} hire(s)`, category: 'salaries' }, agentRunId }, company);
    if (res.status === 'completed' && res.response) {
      budget = { checked: true, ...res.response };
      budgetEvidence = res.evidence;
      budgetLine = res.response.known ? `Budget (Finance): ${res.response.affordable ? 'affordable' : 'NOT affordable'} — ${res.response.basis}` : `Budget (Finance): cannot tell — ${res.response.basis}`;
    } else {
      budget = { checked: false, reason: res.error ?? 'Finance did not answer' };
      budgetLine = 'Budget: NOT verified — Finance could not answer the budget check.';
      dataGaps.push(`The salary budget could not be checked with Finance (${res.error ?? 'no answer'}). Enable the Finance department and record income and expenses to get a budget check.`);
    }
  } else dataGaps.push('The vacancy has no salary range, so no offer request was created. Set the salary range on the vacancy or give an offer salary.');

  const approvals: Approval[] = [];
  const skipped: { applicationId: string; reason: string }[] = [];
  const channel = opts.channel ?? 'email';
  if (salary !== null) {
    for (const r of recommended) {
      const app = await loadApplication(db, r.applicationId);
      const to = channel === 'email' ? app.candidate_email : app.candidate_phone;
      if (!to) {
        skipped.push({ applicationId: r.applicationId, reason: `No ${channel === 'email' ? 'email address' : 'phone number'} on file` });
        continue;
      }
      const pending = await db.maybeOne("SELECT 1 FROM approvals WHERE action_type = 'hr.send_offer' AND status = 'pending' AND related_id = $1", [r.applicationId]);
      if (pending) {
        skipped.push({ applicationId: r.applicationId, reason: 'An offer request for this candidate is already waiting for the Founder' });
        continue;
      }
      const salaryText = `${money(salary, company.currency)} per ${v.salary_period}`;
      const others = shortlist.ranked.filter((x) => x.applicationId !== r.applicationId).slice(0, 5);
      approvals.push(
        await propose({
          actionType: 'hr.send_offer',
          title: `Send job offer to ${r.candidateName} for ${v.title}`,
          summary: [
            `Recommendation: offer ${r.candidateName} the ${v.title} role at ${salaryText} (${salaryBasis}).`,
            `Rank ${r.rank} of ${shortlist.ranked.length}; score ${r.score ?? 'n/a'}${r.provisional ? ' (provisional — assessment or interview not recorded yet)' : ''}.`,
            ...r.components.map((c) => `• ${c.label} (weight ${c.weight}%): ${c.score === null ? 'not scored' : c.score} — ${c.explanation}`),
            r.strengths.length ? `Strengths: ${r.strengths.join('; ')}.` : '',
            r.weaknesses.length ? `Weaknesses: ${r.weaknesses.join('; ')}.` : '',
            others.length ? `Other candidates: ${others.map((o) => `${o.candidateName} (${o.score ?? 'n/a'})`).join(', ')}. They stay in the pipeline — approving this offer rejects no one.` : '',
            budgetLine,
          ].filter(Boolean).join('\n'),
          payload: { applicationId: r.applicationId, salary, salaryPeriod: v.salary_period, startDate: opts.startDate, channel, message: offerMessage({ candidateName: r.candidateName, title: v.title, company: company.name, salaryText, startDate: opts.startDate }) },
          evidence: [
            { kind: 'record', label: `Score breakdown for ${r.candidateName}`, ref: `hr_applications:${r.applicationId}`, verified: true },
            { kind: 'calculation', label: 'Ranking by configurable weights', ref: `hr_vacancies:${v.id}:weights`, verified: true, excerpt: JSON.stringify(v.weights) },
            ...budgetEvidence,
          ],
          costEstimate: v.salary_period === 'year' ? salary : salary * 12,
          currency: company.currency,
          benefits: [`Fills 1 of ${remaining} open position(s) for ${v.title}`, ...r.strengths.slice(0, 3)],
          risks: [...r.weaknesses.slice(0, 3), ...(r.provisional ? ['The score is provisional'] : []), ...(budget?.checked && budget.known && !budget.affordable ? ['Finance reports this salary is not affordable right now'] : []), ...(budget?.checked ? [] : ['The salary budget was not verified by Finance']), 'An offer message cannot be recalled once delivered'],
          relatedType: 'hr_application',
          relatedId: r.applicationId,
        }),
      );
    }
  }

  const report = { ...shortlist, recommended: recommended.map((r) => r.applicationId), recommendedNames: recommended.map((r) => r.candidateName), basis, proposedSalary: salary, salaryBasis, skipped, dataGaps };
  const rec = await db.insert('hr_recommendations', {
    vacancy_id: vacancyId,
    report,
    budget: budget ?? undefined,
    approval_ids: json(approvals.map((a) => a.id)),
    created_by_type: actor.kind,
    created_by_id: actor.kind === 'user' ? actor.userId : actor.kind === 'agent' ? actor.agentId : actor.name,
  });
  await audit(db, actor, { action: 'hr.shortlist.recommended', entityType: 'hr_vacancy', entityId: vacancyId, summary: `Shortlist for ${v.title}: recommended ${recommended.map((r) => r.candidateName).join(', ')}; ${approvals.length} offer request(s) sent to the Founder` });
  return { recommendationId: rec.id as string, report, budget, approvals, dataGaps };
}

export async function listRecommendations(db: TenantDb, vacancyId?: string) {
  return db.query(
    `SELECT r.id, r.vacancy_id, v.title AS vacancy_title, r.created_at, r.created_by_type, jsonb_array_length(r.approval_ids) AS offer_requests,
            r.report->'recommendedNames' AS recommended, r.report->>'basis' AS basis, coalesce(r.budget->>'checked', 'false') = 'true' AS budget_checked
     FROM hr_recommendations r JOIN hr_vacancies v ON v.id = r.vacancy_id WHERE ($1::uuid IS NULL OR r.vacancy_id = $1) ORDER BY r.created_at DESC LIMIT 200`,
    [vacancyId ?? null],
  );
}

export async function getRecommendation(db: TenantDb, id: string) {
  const r = await db.maybeOne<any>('SELECT r.*, v.title AS vacancy_title FROM hr_recommendations r JOIN hr_vacancies v ON v.id = r.vacancy_id WHERE r.id = $1', [id]);
  if (!r) throw notFound('Recommendation');
  const approvals = await db.query('SELECT id, title, status, decided_at FROM approvals WHERE id = ANY($1::uuid[])', [r.approval_ids]);
  return { id: r.id, vacancy_id: r.vacancy_id, vacancy_title: r.vacancy_title, created_at: r.created_at, basis: r.report.basis, budget: r.budget, ranked: r.report.ranked, skill_groups: r.report.skillGroups, recommended: r.report.recommendedNames, data_gaps: r.report.dataGaps, approvals };
}

// ------------------------------------------------------------ appeals / corrections ------------------------------------------------------------

export async function createAppeal(db: TenantDb, app: any, email: string, message: string) {
  const open = await db.one<{ n: number }>("SELECT count(*)::int AS n FROM hr_appeals WHERE application_id = $1 AND status IN ('open', 'under_review')", [app.id]);
  if (open.n >= 3) throw conflict('Your earlier review requests for this application are still being looked at. We will get back to you.');
  const row = await db.insert('hr_appeals', { application_id: app.id, email, message });
  await addApplicationEvent(db, CAREERS_ACTOR, app.id, { event: 'appeal_received', reason: 'The candidate asked for a review / correction', actorName: 'Candidate (careers page)' });
  await audit(db, CAREERS_ACTOR, { action: 'hr.appeal.received', entityType: 'hr_appeal', entityId: row.id, summary: `Review request received for application ${app.reference}` });
  await notify(db, { kind: 'hr.appeal.received', audience: 'managers', severity: 'warning', title: `A candidate asked for a review: ${app.candidate_name} (${app.vacancy_title})`, body: message.slice(0, 400), link: '/app/departments/hr', data: { appealId: row.id, applicationId: app.id } });
  return row;
}

export async function listAppeals(db: TenantDb, status?: string) {
  return db.query(
    `SELECT p.id, p.application_id, a.reference, c.name AS candidate_name, v.title AS vacancy_title, a.stage AS application_stage, p.message, p.status, p.outcome_note,
            p.re_evaluated, p.score_before, p.score_after, u.name AS reviewed_by_name, p.reviewed_at, p.created_at
     FROM hr_appeals p JOIN hr_applications a ON a.id = p.application_id JOIN hr_candidates c ON c.id = a.candidate_id JOIN hr_vacancies v ON v.id = a.vacancy_id
     LEFT JOIN users u ON u.id = p.reviewed_by
     WHERE ($1::text IS NULL OR p.status = $1) ORDER BY (p.status IN ('open', 'under_review')) DESC, p.created_at DESC LIMIT 500`,
    [status ?? null],
  );
}

export const appealReviewInput = z.object({
  outcome: z.enum(['under_review', 'upheld', 'corrected', 'dismissed']),
  note: z.string().trim().min(5, 'Explain the outcome in a sentence').max(4000),
  /** Corrections to the application data the candidate asked for. */
  experienceYears: z.preprocess((v) => (v === '' || v === undefined || v === null ? undefined : Number(v)), z.number().min(0).max(60).optional()),
  skills: z.preprocess((v) => (v === undefined || v === '' ? undefined : parseSkills(v as any)), z.array(z.string()).max(40).optional()),
  /** Reply to the candidate. Sending it is an external message and goes to the Founder for approval. */
  replyMessage: z.string().trim().min(10).max(4000).optional(),
});

/**
 * A person reviews an appeal: optionally corrects the data, the application is re-scored,
 * and an upheld appeal reopens a rejected application for a fresh human evaluation.
 */
export async function reviewAppeal(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, id: string, input: z.infer<typeof appealReviewInput>) {
  const appeal = await db.maybeOne<any>('SELECT * FROM hr_appeals WHERE id = $1', [id]);
  if (!appeal) throw notFound('Appeal');
  if (['upheld', 'corrected', 'dismissed'].includes(appeal.status)) throw conflict(`This review request was already closed as ${appeal.status}`);
  const app = await loadApplication(db, appeal.application_id);
  const before: number | null = app.score;
  let after: number | null = before;
  let reEvaluated = false;
  let reopened = false;
  if (input.outcome !== 'under_review') {
    if (input.experienceYears !== undefined || input.skills !== undefined) {
      await db.exec('UPDATE hr_applications SET experience_years = coalesce($2, experience_years), skills = coalesce($3::jsonb, skills) WHERE id = $1', [app.id, input.experienceYears ?? null, input.skills ? JSON.stringify(input.skills) : null]);
      await addApplicationEvent(db, actor, app.id, { event: 'data_corrected', reason: `Corrected after the candidate's request: ${[input.experienceYears !== undefined ? `experience ${input.experienceYears} years` : '', input.skills ? `skills ${input.skills.join(', ')}` : ''].filter(Boolean).join('; ')}` });
    }
    if (input.outcome !== 'dismissed') {
      after = (await rescoreApplication(db, app.id)).total;
      reEvaluated = true;
    }
    if (input.outcome === 'upheld' && app.stage === 'rejected') {
      await db.exec("UPDATE hr_applications SET stage = 'screening', rejection_reason = NULL WHERE id = $1", [app.id]);
      await addApplicationEvent(db, actor, app.id, { event: 'reopened', fromStage: 'rejected', toStage: 'screening', reason: `Appeal upheld: ${input.note}` });
      reopened = true;
    }
  }
  const row = await db.update('hr_appeals', id, { status: input.outcome, outcome_note: input.note, re_evaluated: reEvaluated, score_before: before, score_after: after, reviewed_by: actor.userId, reviewed_at: new Date() });
  if (!reopened) await addApplicationEvent(db, actor, app.id, { event: `appeal_${input.outcome}`, reason: input.note });
  await audit(db, actor, { action: `hr.appeal.${input.outcome}`, entityType: 'hr_appeal', entityId: id, summary: `Review request for ${app.candidate_name} (${app.reference}) marked ${input.outcome.replace('_', ' ')}${reopened ? '; the application was reopened' : ''}` });
  return { appeal: row, application: { id: app.id, stage: reopened ? 'screening' : app.stage, scoreBefore: before, scoreAfter: after, reEvaluated, reopened }, candidate: { name: app.candidate_name, email: app.candidate_email }, vacancyTitle: app.vacancy_title };
}

// ------------------------------------------------------------ candidate data removal ------------------------------------------------------------

/**
 * Remove a candidate's personal data on request. Identity, contact details, resume, cover
 * letter, answers and interview notes are erased; the anonymous application rows and their
 * timeline remain so the hiring record stays coherent. Approval and audit records are
 * append-only and keep whatever they recorded at the time.
 */
export async function anonymiseCandidate(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, candidateId: string, reason: string) {
  const c = await db.maybeOne<any>('SELECT * FROM hr_candidates WHERE id = $1', [candidateId]);
  if (!c) throw notFound('Candidate');
  if (c.anonymised_at) throw conflict('This candidate\'s data was already removed');
  const apps = await db.query<any>('SELECT id, resume_document_id, stage FROM hr_applications WHERE candidate_id = $1', [candidateId]);
  for (const a of apps) {
    if (a.resume_document_id) await deleteDocument(db, actor, a.resume_document_id).catch(() => undefined);
    await db.exec("UPDATE hr_applications SET cover_letter = NULL, resume_text = NULL, resume_document_id = NULL, skills = '[]', experience_years = NULL, score = NULL, score_breakdown = NULL, review_note = NULL WHERE id = $1", [a.id]);
    await db.exec("UPDATE hr_assessment_results SET answers = '[]', notes = NULL WHERE application_id = $1", [a.id]);
    await db.exec("UPDATE hr_interviews SET notes = NULL, scorecard = '[]' WHERE application_id = $1", [a.id]);
    await db.exec("UPDATE hr_appeals SET email = NULL, message = '[removed at the candidate''s request]' WHERE application_id = $1", [a.id]);
    await db.exec("UPDATE hr_offers SET message = '[removed at the candidate''s request]' WHERE application_id = $1", [a.id]);
    await db.exec("UPDATE outbound_messages SET to_address = '[removed]', to_name = NULL, body = '[removed at the candidate''s request]' WHERE related_type = 'hr_application' AND related_id = $1 AND status <> 'queued'", [a.id]);
    if (ACTIVE_STAGES.includes(a.stage)) {
      await db.exec("UPDATE hr_applications SET stage = 'withdrawn' WHERE id = $1", [a.id]);
      await addApplicationEvent(db, actor, a.id, { event: 'stage_changed', fromStage: a.stage, toStage: 'withdrawn', reason: 'Candidate data removed on request' });
    }
    await addApplicationEvent(db, actor, a.id, { event: 'data_removed', reason });
  }
  await db.exec("UPDATE hr_candidates SET name = 'Removed candidate', email = NULL, phone = NULL, anonymised_at = now(), anonymised_by = $2 WHERE id = $1", [candidateId, actor.userId]);
  await audit(db, actor, { action: 'hr.candidate.anonymised', entityType: 'hr_candidate', entityId: candidateId, summary: `Candidate personal data removed on request (${apps.length} application(s)): ${reason}` });
  return { id: candidateId, anonymised: true, applications: apps.length, note: 'Names recorded earlier in approval and audit records are append-only and remain there.' };
}
