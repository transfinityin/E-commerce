import { z } from 'zod';
import { AppError, ROLE_SETS, badRequest, conflict } from '@transfinity/shared';
import { audit } from '@transfinity/database';
import { requestAction } from '@transfinity/approval-engine';
import { readDocument } from '@transfinity/company-memory';
import { idParams, type RouteKit } from '@transfinity/department-kit';
import { ACTIVE_STAGES, ALL_STAGES, MANUAL_STAGES, addApplicationEvent, money, proposePending } from './common';
import { fairnessCheck } from './scoring';
import {
  closeVacancy,
  contentHash,
  createVacancy,
  draftDescriptionFor,
  getVacancy,
  listVacancies,
  loadVacancy,
  openVacancy,
  salaryRangeText,
  unpublishVacancy,
  updateVacancy,
  vacancyCreateInput,
  vacancyFairness,
  vacancyUpdateInput,
  EMPLOYMENT_TYPES,
} from './vacancies';
import {
  applicationForm,
  assessmentInput,
  changeStage,
  createAssessment,
  getApplication,
  getAssessment,
  getTimeline,
  interviewInput,
  listApplications,
  listAssessments,
  listInterviews,
  loadApplication,
  markReviewed,
  recordAssessmentResult,
  recordScorecard,
  rescoreApplication,
  rescoreVacancy,
  resultInput,
  scheduleInterview,
  scorecardInput,
  setInterviewStatus,
  submitApplication,
} from './applications';
import {
  DEFAULT_REJECTION_TEMPLATE,
  anonymiseCandidate,
  appealReviewInput,
  buildShortlist,
  formatWhen,
  getRecommendation,
  inviteMessage,
  listAppeals,
  listRecommendations,
  offerMessage,
  recommendInput,
  recommendShortlist,
  reviewAppeal,
} from './shortlist';

const isActive = (stage: string) => (ACTIVE_STAGES as readonly string[]).includes(stage);
const optNumber = z.preprocess((v) => (v === '' || v === undefined || v === null ? undefined : Number(v)), z.number().nonnegative().optional());
const optDate = z.preprocess((v) => (v === '' || v === null ? undefined : v), z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional());
const channel = z.enum(['email', 'whatsapp']).optional();

export function recruitmentRoutes(kit: RouteKit): void {
  // ---------------- careers page setting ----------------
  kit.route({
    method: 'GET',
    path: '/careers',
    async handler({ db }) {
      const c = await db.one<any>('SELECT slug, careers_enabled FROM companies WHERE id = $1', [db.companyId]);
      const n = await db.one<{ n: number }>("SELECT count(*)::int AS n FROM hr_vacancies WHERE status = 'open' AND published");
      return { enabled: c.careers_enabled, slug: c.slug, jobsPath: `/api/v1/hr/public/${c.slug}/jobs`, publishedVacancies: n.n };
    },
  });
  kit.route({
    method: 'PUT',
    path: '/careers',
    roles: ROLE_SETS.admins,
    body: z.object({ enabled: z.boolean() }),
    async handler({ db, actor, body }) {
      await db.exec('UPDATE companies SET careers_enabled = $2 WHERE id = $1', [db.companyId, body.enabled]);
      await audit(db, actor, { action: 'hr.careers_page.toggled', entityType: 'company', entityId: db.companyId, summary: `Public careers page ${body.enabled ? 'enabled' : 'disabled'}` });
      return { enabled: body.enabled };
    },
  });

  // ---------------- vacancies ----------------
  kit.route({ method: 'GET', path: '/vacancies', query: z.object({ status: z.enum(['draft', 'open', 'closed']).optional() }), handler: ({ db, query }) => listVacancies(db, query) });
  kit.route({ method: 'POST', path: '/vacancies', body: vacancyCreateInput, handler: ({ db, actor, body }) => createVacancy(db, actor, body) });
  kit.route({ method: 'GET', path: '/vacancies/:id', params: idParams, handler: ({ db, params, company }) => getVacancy(db, params.id, company.currency) });
  kit.route({ method: 'PATCH', path: '/vacancies/:id', params: idParams, body: vacancyUpdateInput, handler: ({ db, actor, params, body }) => updateVacancy(db, actor, params.id, body) });
  kit.route({
    method: 'POST',
    path: '/vacancies/:id/draft-description',
    params: idParams,
    body: z.object({ apply: z.boolean().optional() }),
    async handler({ db, actor, params, body, company }) {
      const v = await loadVacancy(db, params.id);
      const draft = draftDescriptionFor(v, company.name, company.currency);
      let applied = false;
      if (body.apply) {
        await updateVacancy(db, actor, v.id, { description: draft });
        applied = true;
      }
      return { draft, applied, isDraft: true, notice: 'Template draft built from the structured requirements. Edit it — especially the responsibilities — before asking to publish.' };
    },
  });
  kit.route({
    method: 'GET',
    path: '/vacancies/:id/fairness',
    params: idParams,
    async handler({ db, params }) {
      const flags = vacancyFairness(await loadVacancy(db, params.id));
      return { ok: !flags.some((f) => f.severity === 'block'), flags };
    },
  });
  kit.route({
    method: 'POST',
    path: '/fairness-check',
    body: z.object({ text: z.string().max(20000) }),
    handler: async ({ body }) => {
      const flags = fairnessCheck([{ field: 'text', text: body.text }]);
      return { ok: !flags.some((f) => f.severity === 'block'), flags };
    },
  });
  kit.route({ method: 'POST', path: '/vacancies/:id/open', params: idParams, handler: ({ db, actor, params }) => openVacancy(db, actor, params.id) });
  kit.route({ method: 'POST', path: '/vacancies/:id/unpublish', params: idParams, handler: ({ db, actor, params }) => unpublishVacancy(db, actor, params.id) });
  kit.route({ method: 'POST', path: '/vacancies/:id/close', params: idParams, body: z.object({ reason: z.string().max(500).optional() }), handler: ({ db, actor, params, body }) => closeVacancy(db, actor, params.id, body.reason) });
  kit.route({
    method: 'POST',
    path: '/vacancies/:id/publish',
    params: idParams,
    async handler({ db, actor, params, company }) {
      const v = await loadVacancy(db, params.id);
      if (v.status === 'closed') throw conflict('This vacancy is closed');
      if (v.published) throw conflict('This vacancy is already published');
      if (!String(v.description).trim()) throw badRequest('Write the job description first (the draft helper gives you a starting point)');
      const flags = vacancyFairness(v);
      const blocking = flags.filter((f) => f.severity === 'block');
      if (blocking.length) {
        throw new AppError('fairness_check_failed', `The job description contains wording that discriminates on ${[...new Set(blocking.map((f) => f.category.replace('_', ' ')))].join(', ')}: ${blocking.map((f) => `"${f.match}"`).join(', ')}. Remove it before publishing.`, 400, { flags });
      }
      const careers = await db.one<{ careers_enabled: boolean }>('SELECT careers_enabled FROM companies WHERE id = $1', [db.companyId]);
      if (!careers.careers_enabled) throw conflict('The public careers page is switched off. Enable it in HR → Careers page first.');
      if (await db.maybeOne("SELECT 1 FROM approvals WHERE action_type = 'hr.publish_vacancy' AND status = 'pending' AND related_id = $1", [v.id])) throw conflict('A publishing request for this vacancy is already waiting for the Founder');
      const range = salaryRangeText(v, company.currency);
      return requestAction(db, actor, {
        actionType: 'hr.publish_vacancy',
        title: `Publish vacancy on the careers page: ${v.title}`,
        summary: [
          `${v.title} — ${v.department}${v.location ? `, ${v.location}` : ''}; ${v.openings} opening(s).`,
          `Salary shown to the public: ${v.show_salary && range ? range : 'not shown'}.`,
          `Must-have: ${(v.must_have ?? []).join(', ') || 'none listed'}. Minimum experience: ${v.min_experience_years ?? 'none'}.`,
          '',
          'Job description that will be published:',
          v.description,
        ].join('\n'),
        payload: { vacancyId: v.id, contentHash: contentHash(v) },
        evidence: [{ kind: 'record', label: `Vacancy ${v.title}`, ref: `hr_vacancies:${v.id}`, verified: true }, { kind: 'calculation', label: 'Fairness wording check passed (no blocking terms)', ref: `hr_vacancies:${v.id}:fairness`, verified: true }],
        benefits: ['Candidates can find the role and apply through the careers page'],
        risks: ['The posting is public as soon as this is approved', ...flags.map((f) => `Review the wording "${f.match}" (${f.category.replace('_', ' ')}): ${f.advice}`)],
        relatedType: 'hr_vacancy',
        relatedId: v.id,
      });
    },
  });
  kit.route({ method: 'POST', path: '/vacancies/:id/screen', params: idParams, handler: async ({ db, actor, params }) => { await loadVacancy(db, params.id); return rescoreVacancy(db, actor, params.id); } });
  kit.route({ method: 'GET', path: '/vacancies/:id/shortlist', params: idParams, handler: ({ db, params, company }) => buildShortlist(db, params.id, company.currency) });
  kit.route({
    method: 'POST',
    path: '/vacancies/:id/recommend',
    params: idParams,
    body: recommendInput,
    handler: ({ db, actor, params, body, company }) => recommendShortlist(db, actor, company, params.id, body, (input) => proposePending(db, actor, input)),
  });
  kit.route({ method: 'GET', path: '/recommendations', query: z.object({ vacancyId: z.uuid().optional() }), handler: ({ db, query }) => listRecommendations(db, query.vacancyId) });
  kit.route({ method: 'GET', path: '/recommendations/:id', params: idParams, handler: ({ db, params }) => getRecommendation(db, params.id) });

  // ---------------- applications / candidates ----------------
  kit.route({
    method: 'GET',
    path: '/applications',
    query: z.object({ vacancyId: z.uuid().optional(), stage: z.enum(ALL_STAGES).optional(), q: z.string().max(100).optional() }),
    handler: ({ db, query }) => listApplications(db, query),
  });
  kit.route({
    method: 'POST',
    path: '/applications',
    upload: true,
    async handler({ db, actor, file, req }) {
      // Manual intake (walk-in, referral, job board): multipart with an optional resume, or plain JSON.
      const raw = (file?.fields ?? (req.body as Record<string, unknown>) ?? {}) as Record<string, unknown>;
      const meta = z.object({ vacancyId: z.uuid(), source: z.string().trim().min(2).max(40).optional() }).safeParse(raw);
      const form = applicationForm.safeParse(raw);
      if (!meta.success) throw badRequest('Choose the vacancy this candidate is applying for');
      if (!form.success) throw badRequest(form.error.issues[0]?.message ?? 'Invalid application', z.treeifyError(form.error));
      const vacancy = await loadVacancy(db, meta.data.vacancyId);
      if (vacancy.status !== 'open') throw conflict('Open the vacancy before adding candidates to it');
      const out = await submitApplication(db, actor, vacancy, { ...form.data, phone: form.data.phone || null, source: meta.data.source ?? 'manual', file: file && file.data.length ? file : null });
      return { id: out.application.id, reference: out.application.reference, candidateId: out.candidate.id, score: out.breakdown.total, resumeStatus: out.resumeStatus };
    },
  });
  kit.route({ method: 'GET', path: '/applications/:id', params: idParams, handler: ({ db, params }) => getApplication(db, params.id) });
  kit.route({ method: 'GET', path: '/applications/:id/timeline', params: idParams, handler: async ({ db, params }) => { await loadApplication(db, params.id); return getTimeline(db, params.id); } });
  kit.route({
    method: 'GET',
    path: '/applications/:id/resume',
    params: idParams,
    async handler({ db, params, actor, reply }) {
      const app = await loadApplication(db, params.id);
      if (!app.resume_document_id) throw new AppError('not_found', 'No resume is stored for this application', 404);
      const { doc, data } = await readDocument(db, app.resume_document_id);
      await audit(db, actor, { action: 'hr.resume.downloaded', entityType: 'hr_application', entityId: app.id, summary: `Resume of ${app.candidate_name} downloaded` });
      reply.header('Content-Type', 'application/octet-stream').header('X-Content-Type-Options', 'nosniff').header('Content-Disposition', `attachment; filename="${encodeURIComponent(doc.filename)}"`).send(data);
      return undefined;
    },
  });
  kit.route({
    method: 'POST',
    path: '/applications/:id/stage',
    params: idParams,
    body: z.object({ stage: z.enum(MANUAL_STAGES), reason: z.string().trim().max(1000).optional() }),
    handler: ({ db, actor, params, body }) => changeStage(db, actor, params.id, body.stage, body.reason),
  });
  kit.route({ method: 'POST', path: '/applications/:id/review', params: idParams, body: z.object({ note: z.string().trim().min(3).max(4000) }), handler: ({ db, actor, params, body }) => markReviewed(db, actor, params.id, body.note) });
  kit.route({ method: 'POST', path: '/applications/:id/rescore', params: idParams, handler: ({ db, params }) => rescoreApplication(db, params.id) });

  kit.route({
    method: 'POST',
    path: '/applications/:id/offer',
    params: idParams,
    body: z.object({ salary: z.coerce.number().positive(), salaryPeriod: z.enum(['month', 'year']).optional(), startDate: optDate, channel, message: z.string().trim().min(10).max(6000).optional() }),
    async handler({ db, actor, params, body, company }) {
      const app = await loadApplication(db, params.id);
      if (!isActive(app.stage)) throw conflict(`This application is ${app.stage}; an offer cannot be sent`);
      const ch = body.channel ?? 'email';
      if (!(ch === 'email' ? app.candidate_email : app.candidate_phone)) throw badRequest(`The candidate has no ${ch === 'email' ? 'email address' : 'phone number'} on file`);
      if (await db.maybeOne("SELECT 1 FROM approvals WHERE action_type = 'hr.send_offer' AND status = 'pending' AND related_id = $1", [app.id])) throw conflict('An offer request for this candidate is already waiting for the Founder');
      const period = body.salaryPeriod ?? app.vacancy_salary_period;
      const salaryText = `${money(body.salary, company.currency)} per ${period}`;
      const b = app.score_breakdown ?? {};
      return requestAction(db, actor, {
        actionType: 'hr.send_offer',
        title: `Send job offer to ${app.candidate_name} for ${app.vacancy_title}`,
        summary: [`Offer ${app.candidate_name} the ${app.vacancy_title} role at ${salaryText}.`, `Score ${app.score ?? 'n/a'}${b.provisional ? ' (provisional)' : ''}.`, b.strengths?.length ? `Strengths: ${b.strengths.join('; ')}.` : '', b.weaknesses?.length ? `Weaknesses: ${b.weaknesses.join('; ')}.` : '', 'Only this candidate is affected; nobody else is rejected by this.'].filter(Boolean).join('\n'),
        payload: { applicationId: app.id, salary: body.salary, salaryPeriod: period, startDate: body.startDate, channel: ch, message: body.message ?? offerMessage({ candidateName: app.candidate_name, title: app.vacancy_title, company: company.name, salaryText, startDate: body.startDate }) },
        evidence: [{ kind: 'record', label: `Score breakdown for ${app.candidate_name}`, ref: `hr_applications:${app.id}`, verified: true }],
        costEstimate: period === 'year' ? body.salary : body.salary * 12,
        currency: company.currency,
        benefits: [`Moves ${app.vacancy_title} towards being filled`],
        risks: ['An offer message cannot be recalled once delivered', 'The salary budget was not checked with Finance in this request (use "Recommend shortlist" for a budget check)'],
        relatedType: 'hr_application',
        relatedId: app.id,
      });
    },
  });
  kit.route({
    method: 'POST',
    path: '/applications/:id/offer-response',
    params: idParams,
    body: z.object({ response: z.enum(['accepted', 'declined']), note: z.string().trim().max(1000).optional() }),
    async handler({ db, actor, params, body }) {
      const app = await loadApplication(db, params.id);
      const offer = await db.maybeOne<any>("SELECT id FROM hr_offers WHERE application_id = $1 AND status = 'sent' ORDER BY created_at DESC LIMIT 1", [app.id]);
      if (!offer || app.stage !== 'offered') throw conflict('There is no open offer for this candidate');
      await db.exec('UPDATE hr_offers SET status = $2, responded_at = now() WHERE id = $1', [offer.id, body.response]);
      await addApplicationEvent(db, actor, app.id, { event: `offer_${body.response}`, reason: body.note ?? `The candidate ${body.response} the offer` });
      if (body.response === 'declined') await changeStage(db, actor, app.id, 'withdrawn', 'The candidate declined the offer');
      await audit(db, actor, { action: `hr.offer.${body.response}`, entityType: 'hr_application', entityId: app.id, summary: `${app.candidate_name} ${body.response} the offer for ${app.vacancy_title}` });
      return { applicationId: app.id, offer: body.response, next: body.response === 'accepted' ? 'Use "Hire" to create the employee record (needs the Founder\'s approval).' : 'The application was marked withdrawn.' };
    },
  });
  kit.route({
    method: 'POST',
    path: '/applications/:id/hire',
    params: idParams,
    body: z.object({ joinDate: optDate, salary: optNumber, salaryPeriod: z.enum(['month', 'year']).optional(), designation: z.string().trim().min(1).max(120).optional(), department: z.string().trim().min(1).max(80).optional(), employmentType: z.enum(EMPLOYMENT_TYPES).optional(), managerId: z.uuid().optional() }),
    async handler({ db, actor, params, body, company }) {
      const app = await loadApplication(db, params.id);
      if (!isActive(app.stage) && app.stage !== 'offered') throw conflict(`This application is ${app.stage}; the candidate cannot be hired from it`);
      if (await db.maybeOne("SELECT 1 FROM approvals WHERE action_type = 'hr.hire_candidate' AND status = 'pending' AND related_id = $1", [app.id])) throw conflict('A hiring request for this candidate is already waiting for the Founder');
      const offer = await db.maybeOne<any>("SELECT salary, salary_period, status FROM hr_offers WHERE application_id = $1 AND status IN ('sent', 'accepted') ORDER BY created_at DESC LIMIT 1", [app.id]);
      const salary = body.salary ?? offer?.salary ?? null;
      const period = body.salaryPeriod ?? offer?.salary_period ?? app.vacancy_salary_period;
      return requestAction(db, actor, {
        actionType: 'hr.hire_candidate',
        title: `Hire ${app.candidate_name} as ${body.designation ?? app.vacancy_title}`,
        summary: [
          `Create the employee record and onboarding checklist for ${app.candidate_name} (${app.vacancy_title}).`,
          salary !== null ? `Salary: ${money(salary, company.currency)} per ${period}.` : 'Salary: not recorded.',
          offer ? `Offer status: ${offer.status}.` : 'No offer was sent through the system for this candidate.',
          `Score ${app.score ?? 'n/a'}. Other candidates are not affected.`,
        ].join('\n'),
        payload: { applicationId: app.id, ...body },
        evidence: [{ kind: 'record', label: `Application ${app.reference}`, ref: `hr_applications:${app.id}`, verified: true }],
        costEstimate: salary === null ? null : period === 'year' ? salary : salary * 12,
        currency: company.currency,
        benefits: [`Fills an opening for ${app.vacancy_title}`],
        risks: ['Creates a salary commitment'],
        relatedType: 'hr_application',
        relatedId: app.id,
      });
    },
  });

  const rejectRequest = async (ctx: { db: any; actor: any }, rejections: { applicationId: string; reason: string }[], opts: { sendMessage?: boolean; channel?: 'email' | 'whatsapp'; messageTemplate?: string }) => {
    const { db, actor } = ctx;
    const lines: string[] = [];
    const names: string[] = [];
    for (const r of rejections) {
      const app = await loadApplication(db, r.applicationId);
      if (!isActive(app.stage)) throw conflict(`${app.candidate_name}'s application is ${app.stage} and cannot be rejected`);
      names.push(app.candidate_name);
      lines.push(`• ${app.candidate_name} (${app.vacancy_title}, ref ${app.reference}) — reason: ${r.reason}. Score ${app.score ?? 'n/a'}${app.score_breakdown?.provisional ? ' (provisional)' : ''}; reviewed by a person: ${app.human_reviewed_at ? 'yes' : 'not recorded'}.`);
    }
    return requestAction(db, actor, {
      actionType: 'hr.reject_candidates',
      title: rejections.length === 1 ? `Reject ${names[0]}'s application` : `Reject ${rejections.length} applications (${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''})`,
      summary: [`Close ${rejections.length} application(s) and ${opts.sendMessage === false ? 'send no message' : 'send each candidate the rejection message'}:`, ...lines, '', 'A score alone is not a reason: please check each stated reason. Each candidate can ask for a review afterwards.'].join('\n'),
      payload: { rejections, sendMessage: opts.sendMessage ?? true, channel: opts.channel ?? 'email', messageTemplate: opts.messageTemplate ?? DEFAULT_REJECTION_TEMPLATE },
      evidence: rejections.map((r, i) => ({ kind: 'record' as const, label: `Application of ${names[i]}`, ref: `hr_applications:${r.applicationId}`, verified: true })),
      benefits: ['Candidates get a clear answer instead of waiting'],
      risks: ['Rejection messages cannot be recalled once delivered', 'Candidates may appeal; keep the reasons job-related'],
      relatedType: rejections.length === 1 ? 'hr_application' : 'hr_rejection_batch',
      relatedId: rejections.length === 1 ? rejections[0].applicationId : undefined,
    });
  };
  const rejectOpts = { sendMessage: z.boolean().optional(), channel, messageTemplate: z.string().trim().min(20).max(4000).optional() };
  kit.route({
    method: 'POST',
    path: '/applications/reject',
    body: z.object({ rejections: z.array(z.object({ applicationId: z.uuid(), reason: z.string().trim().min(5).max(1000) })).min(1).max(50), ...rejectOpts }),
    handler: ({ db, actor, body }) => rejectRequest({ db, actor }, body.rejections, body),
  });
  kit.route({
    method: 'POST',
    path: '/applications/:id/reject',
    params: idParams,
    body: z.object({ reason: z.string().trim().min(5, 'Give the job-related reason').max(1000), ...rejectOpts }),
    handler: ({ db, actor, params, body }) => rejectRequest({ db, actor }, [{ applicationId: params.id, reason: body.reason }], body),
  });

  kit.route({
    method: 'GET',
    path: '/candidates',
    query: z.object({ q: z.string().max(100).optional() }),
    handler: ({ db, query }) =>
      db.query(
        `SELECT c.id, c.name, c.email, c.phone, c.source, c.created_at, (c.anonymised_at IS NOT NULL) AS anonymised,
                (SELECT count(*)::int FROM hr_applications a WHERE a.candidate_id = c.id) AS applications
         FROM hr_candidates c WHERE ($1::text IS NULL OR c.name ILIKE '%' || $1 || '%' OR c.email ILIKE '%' || $1 || '%') ORDER BY c.created_at DESC LIMIT 1000`,
        [query.q?.trim() || null],
      ),
  });
  kit.route({
    method: 'POST',
    path: '/candidates/:id/anonymise',
    roles: ROLE_SETS.admins,
    params: idParams,
    body: z.object({ reason: z.string().trim().min(3).max(500).optional() }),
    handler: ({ db, actor, params, body }) => anonymiseCandidate(db, actor, params.id, body.reason ?? 'Requested by the candidate'),
  });
  kit.route({
    method: 'DELETE',
    path: '/candidates/:id',
    roles: ROLE_SETS.admins,
    params: idParams,
    query: z.object({ reason: z.string().trim().min(3).max(500).optional() }),
    handler: ({ db, actor, params, query }) => anonymiseCandidate(db, actor, params.id, query.reason ?? 'Requested by the candidate'),
  });

  // ---------------- assessments ----------------
  kit.route({ method: 'GET', path: '/assessments', query: z.object({ vacancyId: z.uuid().optional() }), handler: ({ db, query }) => listAssessments(db, query.vacancyId) });
  kit.route({ method: 'POST', path: '/assessments', body: assessmentInput, handler: ({ db, actor, body }) => createAssessment(db, actor, body) });
  kit.route({ method: 'GET', path: '/assessments/:id', params: idParams, handler: ({ db, params }) => getAssessment(db, params.id) });
  kit.route({ method: 'POST', path: '/assessments/:id/results', params: idParams, body: resultInput, handler: ({ db, actor, params, body }) => recordAssessmentResult(db, actor, params.id, body) });

  // ---------------- interviews ----------------
  kit.route({
    method: 'GET',
    path: '/interviews',
    query: z.object({ applicationId: z.uuid().optional(), vacancyId: z.uuid().optional(), status: z.enum(['scheduled', 'completed', 'cancelled', 'no_show']).optional() }),
    handler: ({ db, query }) => listInterviews(db, query),
  });
  kit.route({ method: 'POST', path: '/interviews', body: interviewInput, handler: ({ db, actor, body }) => scheduleInterview(db, actor, body) });
  kit.route({ method: 'POST', path: '/interviews/:id/scorecard', params: idParams, body: scorecardInput, handler: ({ db, actor, params, body }) => recordScorecard(db, actor, params.id, body) });
  kit.route({ method: 'POST', path: '/interviews/:id/cancel', params: idParams, body: z.object({ reason: z.string().trim().max(500).optional() }), handler: ({ db, actor, params, body }) => setInterviewStatus(db, actor, params.id, 'cancelled', body.reason) });
  kit.route({ method: 'POST', path: '/interviews/:id/no-show', params: idParams, body: z.object({ reason: z.string().trim().max(500).optional() }), handler: ({ db, actor, params, body }) => setInterviewStatus(db, actor, params.id, 'no_show', body.reason) });
  kit.route({
    method: 'POST',
    path: '/interviews/:id/invite',
    params: idParams,
    body: z.object({ channel, message: z.string().trim().min(10).max(4000).optional() }),
    async handler({ db, actor, params, body, company }) {
      const iv = await db.maybeOne<any>('SELECT * FROM hr_interviews WHERE id = $1', [params.id]);
      if (!iv) throw new AppError('not_found', 'Interview not found', 404);
      if (iv.status !== 'scheduled') throw conflict(`This interview is ${iv.status}`);
      if (iv.invite_sent_at) throw conflict('The invitation for this interview was already sent');
      const app = await loadApplication(db, iv.application_id);
      const ch = body.channel ?? 'email';
      if (!(ch === 'email' ? app.candidate_email : app.candidate_phone)) throw badRequest(`The candidate has no ${ch === 'email' ? 'email address' : 'phone number'} on file`);
      if (await db.maybeOne("SELECT 1 FROM approvals WHERE action_type = 'hr.send_interview_invite' AND status = 'pending' AND related_id = $1", [iv.id])) throw conflict('An invitation for this interview is already waiting for the Founder');
      const message = body.message ?? inviteMessage({ candidateName: app.candidate_name, title: app.vacancy_title, company: company.name, when: formatWhen(new Date(iv.scheduled_at), company.timezone), mode: iv.mode, location: iv.location, interviewer: iv.interviewer_name });
      return requestAction(db, actor, {
        actionType: 'hr.send_interview_invite',
        title: `Invite ${app.candidate_name} to interview for ${app.vacancy_title}`,
        summary: `Send this ${ch} to ${app.candidate_name}:\n\n${message}`,
        payload: { interviewId: iv.id, channel: ch, message },
        evidence: [{ kind: 'record', label: 'Scheduled interview', ref: `hr_interviews:${iv.id}`, verified: true }],
        benefits: ['The candidate learns the interview time'],
        risks: ['The message is sent in the company name and cannot be recalled'],
        relatedType: 'hr_interview',
        relatedId: iv.id,
      });
    },
  });

  // ---------------- appeals / corrections ----------------
  kit.route({ method: 'GET', path: '/appeals', query: z.object({ status: z.enum(['open', 'under_review', 'upheld', 'corrected', 'dismissed']).optional() }), handler: ({ db, query }) => listAppeals(db, query.status) });
  kit.route({
    method: 'GET',
    path: '/appeals/:id',
    params: idParams,
    async handler({ db, params }) {
      const row = (await listAppeals(db)).find((a: any) => a.id === params.id) ?? (await db.maybeOne('SELECT * FROM hr_appeals WHERE id = $1', [params.id]));
      if (!row) throw new AppError('not_found', 'Appeal not found', 404);
      return { ...row, application: await getApplication(db, row.application_id) };
    },
  });
  kit.route({
    method: 'POST',
    path: '/appeals/:id/review',
    params: idParams,
    body: appealReviewInput,
    async handler({ db, actor, params, body }) {
      const out = await reviewAppeal(db, actor, params.id, body);
      let reply: unknown = null;
      if (body.replyMessage) {
        if (!out.candidate.email) reply = { sent: false, reason: 'The candidate has no email address on file' };
        else {
          try {
            // Telling the candidate is an external message: it goes through the approval engine like any other.
            reply = await db.savepoint(() =>
              requestAction(db, actor, {
                actionType: 'ceo.send_external_message',
                title: `Reply to ${out.candidate.name} about their review request`,
                summary: `Outcome: ${body.outcome.replace('_', ' ')}.\n\nMessage:\n${body.replyMessage}`,
                payload: { channel: 'email', to: out.candidate.email, toName: out.candidate.name, subject: `Your review request — ${out.vacancyTitle}`, body: body.replyMessage },
                relatedType: 'hr_appeal',
                relatedId: params.id,
              }),
            );
          } catch (err) {
            reply = { sent: false, reason: (err as Error).message };
          }
        }
      }
      return { ...out, reply };
    },
  });
}
