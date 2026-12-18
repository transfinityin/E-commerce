import { z } from 'zod';
import { badRequest, conflict, notFound, round2, type Actor } from '@transfinity/shared';
import { audit, json, notify, type TenantDb } from '@transfinity/database';
import { storeDocument } from '@transfinity/company-memory';
import { normaliseWeights, parseSkills, scoreApplication, type ScoreBreakdown } from './scoring';
import { RESUME_EXT, RESUME_MAX_BYTES, resumeTextOf } from './resume';
import { MANUAL_STAGES, addApplicationEvent, newReference } from './common';

export interface ApplicationInput {
  name: string;
  email: string;
  phone?: string | null;
  experienceYears?: number | null;
  skills: string[];
  coverLetter?: string | null;
  source: string;
  file?: { filename: string; mimeType: string; data: Buffer } | null;
}

/** Fields of the application form (public careers page and manual intake). All values arrive as strings. */
export const applicationForm = z.object({
  name: z.string().trim().min(2, 'Please enter your full name').max(120),
  email: z.email('Please enter a valid email address').max(200),
  phone: z.string().trim().max(30).regex(/^[+\d][\d\s()-]{5,}$/, 'Please enter a valid phone number').optional().or(z.literal('')),
  experienceYears: z.preprocess((v) => (v === '' || v === undefined || v === null ? null : Number(v)), z.number().min(0).max(60).nullable()),
  skills: z.preprocess((v) => parseSkills(v as any), z.array(z.string()).max(40)),
  coverLetter: z.string().max(5000).optional(),
  consent: z.preprocess((v) => v === true || v === 'true', z.literal(true, 'Consent to process your application is required')),
});

/** Recompute the transparent score of one application from what is recorded right now. Never changes its stage. */
export async function rescoreApplication(db: TenantDb, applicationId: string): Promise<ScoreBreakdown> {
  const a = await db.maybeOne<any>(
    `SELECT a.id, a.skills, a.experience_years, a.resume_text, v.must_have, v.nice_to_have, v.min_experience_years, v.weights
     FROM hr_applications a JOIN hr_vacancies v ON v.id = a.vacancy_id WHERE a.id = $1`,
    [applicationId],
  );
  if (!a) throw notFound('Application');
  const assessments = await db.query<any>('SELECT s.title, r.percent FROM hr_assessment_results r JOIN hr_assessments s ON s.id = r.assessment_id WHERE r.application_id = $1 ORDER BY r.created_at', [applicationId]);
  const interviews = await db.query<any>("SELECT interviewer_name, overall_rating, recommendation FROM hr_interviews WHERE application_id = $1 AND status = 'completed' AND overall_rating IS NOT NULL ORDER BY completed_at", [applicationId]);
  // Only job-related inputs are passed in: no name, gender, age, religion, caste, marital status, photo or address.
  const breakdown = scoreApplication({
    mustHave: a.must_have ?? [],
    niceToHave: a.nice_to_have ?? [],
    minExperienceYears: a.min_experience_years,
    weights: normaliseWeights(a.weights),
    skills: a.skills ?? [],
    experienceYears: a.experience_years,
    resumeText: a.resume_text,
    assessments: assessments.map((r) => ({ title: r.title, percent: r.percent })),
    interviews: interviews.map((i) => ({ interviewer: i.interviewer_name, rating: i.overall_rating, recommendation: i.recommendation })),
  });
  await db.exec('UPDATE hr_applications SET score = $2, score_breakdown = $3, scored_at = now() WHERE id = $1', [applicationId, breakdown.total, JSON.stringify(breakdown)]);
  return breakdown;
}

export async function rescoreVacancy(db: TenantDb, actor: Actor, vacancyId: string): Promise<{ rescored: number }> {
  const apps = await db.query<{ id: string }>("SELECT id FROM hr_applications WHERE vacancy_id = $1 AND stage NOT IN ('hired', 'rejected', 'withdrawn')", [vacancyId]);
  for (const a of apps) await rescoreApplication(db, a.id);
  await audit(db, actor, { action: 'hr.vacancy.screened', entityType: 'hr_vacancy', entityId: vacancyId, summary: `Re-scored ${apps.length} application(s); no stage was changed` });
  return { rescored: apps.length };
}

/**
 * Record an application (careers page or manual intake): candidate profile, application,
 * encrypted resume, first score and timeline entry. A second application by the same email
 * for the same vacancy is refused.
 */
export async function submitApplication(db: TenantDb, actor: Actor, vacancy: any, input: ApplicationInput) {
  const file = input.file && input.file.data.length > 0 ? input.file : null;
  if (file) {
    if (!RESUME_EXT.test(file.filename)) throw badRequest('Please upload the resume as PDF, DOCX, DOC, ODT, RTF or TXT');
    if (file.data.length > RESUME_MAX_BYTES) throw badRequest('The resume is too large (limit 5 MB)');
  }
  const email = input.email.trim().toLowerCase();
  let candidate = await db.maybeOne<any>('SELECT * FROM hr_candidates WHERE lower(email) = $1', [email]);
  if (candidate) {
    const dup = await db.maybeOne('SELECT 1 FROM hr_applications WHERE vacancy_id = $1 AND candidate_id = $2', [vacancy.id, candidate.id]);
    if (dup) throw conflict('We already have an application from this email address for this role. There is no need to apply again — if something in it needs correcting, please use the review request with your application reference.');
    if (!candidate.phone && input.phone) await db.exec('UPDATE hr_candidates SET phone = $2 WHERE id = $1', [candidate.id, input.phone]);
  } else {
    candidate = await db.insert('hr_candidates', { name: input.name.trim(), email, phone: input.phone || null, source: input.source });
  }
  const app: any = await db.insert('hr_applications', {
    vacancy_id: vacancy.id,
    candidate_id: candidate.id,
    reference: newReference(),
    stage: 'applied',
    source: input.source,
    experience_years: input.experienceYears ?? null,
    skills: json(input.skills),
    cover_letter: input.coverLetter?.trim() || null,
    consent: true,
    consent_at: new Date(),
  });
  let resumeStatus = 'none';
  if (file) {
    const doc = await storeDocument(db, actor, { filename: file.filename, mimeType: file.mimeType, data: file.data, category: 'resume', ownerType: 'hr_application', ownerId: app.id, indexInMemory: false });
    const text = resumeTextOf(doc.filename, file.data, doc.text);
    resumeStatus = text ? 'text_extracted' : 'stored_without_text';
    await db.exec('UPDATE hr_applications SET resume_document_id = $2, resume_text = $3 WHERE id = $1', [app.id, doc.id, text]);
  }
  await addApplicationEvent(db, actor, app.id, { event: 'applied', toStage: 'applied', reason: input.source === 'careers_page' ? 'Applied through the careers page' : `Added by ${actor.kind === 'user' ? (actor.name ?? 'a team member') : 'the system'} (${input.source})` });
  const breakdown = await rescoreApplication(db, app.id);
  await audit(db, actor, { action: 'hr.application.received', entityType: 'hr_application', entityId: app.id, summary: `Application ${app.reference} received for ${vacancy.title} (${input.source})` });
  await notify(db, { kind: 'hr.application.received', audience: 'managers', title: `New application for ${vacancy.title}`, body: `${candidate.name} applied (${input.source.replace('_', ' ')}).`, link: '/app/departments/hr', data: { applicationId: app.id, vacancyId: vacancy.id } });
  return { application: { ...app, score: breakdown.total }, candidate, resumeStatus, breakdown };
}

const APP_SELECT = `
  SELECT a.id, a.reference, a.vacancy_id, v.title AS vacancy_title, a.candidate_id, c.name AS candidate_name, c.email AS candidate_email, c.phone AS candidate_phone,
         a.stage, a.stage_changed_at, a.score, coalesce((a.score_breakdown->>'provisional')::boolean, true) AS provisional, a.experience_years, a.skills, a.source,
         a.created_at, a.human_reviewed_at, (a.resume_document_id IS NOT NULL) AS has_resume, (c.anonymised_at IS NOT NULL) AS anonymised,
         (SELECT string_agg(ap.title, '; ') FROM approvals ap WHERE ap.status = 'pending' AND ap.department = 'hr'
            AND (ap.related_id = a.id::text OR ap.payload->'rejections' @> jsonb_build_array(jsonb_build_object('applicationId', a.id::text)))) AS waiting_for_founder
  FROM hr_applications a JOIN hr_candidates c ON c.id = a.candidate_id JOIN hr_vacancies v ON v.id = a.vacancy_id`;

export async function listApplications(db: TenantDb, filter: { vacancyId?: string; stage?: string; q?: string } = {}) {
  return db.query<any>(
    `${APP_SELECT}
     WHERE ($1::uuid IS NULL OR a.vacancy_id = $1) AND ($2::text IS NULL OR a.stage = $2)
       AND ($3::text IS NULL OR c.name ILIKE '%' || $3 || '%' OR c.email ILIKE '%' || $3 || '%' OR a.reference ILIKE '%' || $3 || '%')
     ORDER BY a.score DESC NULLS LAST, a.created_at LIMIT 1000`,
    [filter.vacancyId ?? null, filter.stage ?? null, filter.q?.trim() || null],
  );
}

export async function getTimeline(db: TenantDb, applicationId: string) {
  return db.query('SELECT id, at, event, from_stage, to_stage, actor_type, actor_name, reason, approval_id FROM hr_application_events WHERE application_id = $1 ORDER BY id', [applicationId]);
}

export async function getApplication(db: TenantDb, id: string) {
  const a = await db.maybeOne<any>(`${APP_SELECT} WHERE a.id = $1`, [id]);
  if (!a) throw notFound('Application');
  const extra = await db.one<any>('SELECT cover_letter, score_breakdown, scored_at, review_note, rejection_reason, consent_at, resume_document_id, (resume_text IS NOT NULL) AS resume_text_available FROM hr_applications WHERE id = $1', [id]);
  const resume = extra.resume_document_id ? await db.maybeOne('SELECT id, filename, size_bytes, created_at FROM documents WHERE id = $1', [extra.resume_document_id]) : null;
  return {
    ...a,
    cover_letter: extra.cover_letter,
    consent_at: extra.consent_at,
    review_note: extra.review_note,
    rejection_reason: extra.rejection_reason,
    scored_at: extra.scored_at,
    score_breakdown: extra.score_breakdown,
    strengths: extra.score_breakdown?.strengths ?? [],
    weaknesses: extra.score_breakdown?.weaknesses ?? [],
    resume: resume ? { ...resume, text_available: extra.resume_text_available } : null,
    assessments: await db.query('SELECT r.id, s.title, r.score, r.max_score, r.percent, r.notes, r.created_at FROM hr_assessment_results r JOIN hr_assessments s ON s.id = r.assessment_id WHERE r.application_id = $1 ORDER BY r.created_at', [id]),
    interviews: await db.query('SELECT id, interviewer_name, mode, scheduled_at, status, overall_rating, recommendation, notes, scorecard, invite_sent_at FROM hr_interviews WHERE application_id = $1 ORDER BY scheduled_at', [id]),
    offers: await db.query('SELECT id, salary, salary_period, start_date, status, created_at, responded_at FROM hr_offers WHERE application_id = $1 ORDER BY created_at', [id]),
    appeals: await db.query('SELECT id, message, status, outcome_note, created_at, reviewed_at FROM hr_appeals WHERE application_id = $1 ORDER BY created_at', [id]),
    timeline: await getTimeline(db, id),
  };
}

export async function loadApplication(db: TenantDb, id: string): Promise<any> {
  const a = await db.maybeOne<any>(
    `SELECT a.*, c.name AS candidate_name, c.email AS candidate_email, c.phone AS candidate_phone, v.title AS vacancy_title, v.department AS vacancy_department,
            v.employment_type AS vacancy_employment_type, v.salary_period AS vacancy_salary_period
     FROM hr_applications a JOIN hr_candidates c ON c.id = a.candidate_id JOIN hr_vacancies v ON v.id = a.vacancy_id WHERE a.id = $1`,
    [id],
  );
  if (!a) throw notFound('Application');
  return a;
}

/** Move an application between the working stages. Offer, hire and rejection are not available here. */
export async function changeStage(db: TenantDb, actor: Actor, id: string, stage: (typeof MANUAL_STAGES)[number], reason?: string) {
  const a = await loadApplication(db, id);
  if (a.stage === stage) return a;
  if (a.stage === 'hired') throw conflict('This candidate has been hired; the application is closed');
  if (a.stage === 'rejected') throw conflict('This application was rejected with the Founder\'s approval. It can only be reopened through an upheld appeal.');
  if (a.stage === 'offered' && stage !== 'withdrawn') throw conflict('An offer has been sent. Record the candidate\'s answer, or mark the application withdrawn.');
  await db.exec('UPDATE hr_applications SET stage = $2 WHERE id = $1', [id, stage]);
  await addApplicationEvent(db, actor, id, { event: 'stage_changed', fromStage: a.stage, toStage: stage, reason: reason ?? null });
  await audit(db, actor, { action: 'hr.application.stage_changed', entityType: 'hr_application', entityId: id, summary: `${a.candidate_name}: ${a.stage} → ${stage}${reason ? ` — ${reason}` : ''}` });
  return { ...a, stage };
}

export async function markReviewed(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, id: string, note: string) {
  const a = await loadApplication(db, id);
  await db.exec('UPDATE hr_applications SET human_reviewed_by = $2, human_reviewed_at = now(), review_note = $3 WHERE id = $1', [id, actor.userId, note]);
  await addApplicationEvent(db, actor, id, { event: 'human_review', reason: note });
  await audit(db, actor, { action: 'hr.application.reviewed', entityType: 'hr_application', entityId: id, summary: `Human review recorded for ${a.candidate_name}` });
  return { id, human_reviewed_by: actor.userId, review_note: note };
}

// ------------------------------------------------------------ assessments ------------------------------------------------------------

const questionLine = (line: string) => {
  const [text, max] = line.split('|').map((s) => s.trim());
  return { text, maxScore: max ? Number(max) : 10 };
};
export const assessmentInput = z.object({
  vacancyId: z.uuid(),
  title: z.string().trim().min(2).max(160),
  instructions: z.string().max(4000).optional(),
  /** Array of questions, or text with one question per line: "Question text | max score". */
  questions: z.preprocess(
    (v) => (typeof v === 'string' ? v.split('\n').map((l) => l.trim()).filter(Boolean).map(questionLine) : v),
    z.array(z.object({ text: z.string().trim().min(2).max(1000), maxScore: z.coerce.number().positive().max(1000).default(10), skill: z.string().max(60).optional() })).min(1).max(100),
  ),
});

export async function createAssessment(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, input: z.infer<typeof assessmentInput>) {
  const vacancy = await db.maybeOne<any>('SELECT id, title FROM hr_vacancies WHERE id = $1', [input.vacancyId]);
  if (!vacancy) throw notFound('Vacancy');
  const questions = input.questions.map((q, i) => ({ id: `q${i + 1}`, text: q.text, maxScore: q.maxScore, skill: q.skill ?? null }));
  const row = await db.insert('hr_assessments', {
    vacancy_id: input.vacancyId,
    title: input.title,
    instructions: input.instructions ?? '',
    questions,
    max_score: round2(questions.reduce((a, q) => a + q.maxScore, 0)),
    created_by: actor.userId,
  });
  await audit(db, actor, { action: 'hr.assessment.created', entityType: 'hr_assessment', entityId: row.id, summary: `Assessment "${row.title}" (${questions.length} questions) created for ${vacancy.title}` });
  return row;
}

export async function listAssessments(db: TenantDb, vacancyId?: string) {
  return db.query(
    `SELECT s.id, s.vacancy_id, v.title AS vacancy_title, s.title, s.max_score, jsonb_array_length(s.questions) AS question_count,
            (SELECT count(*)::int FROM hr_assessment_results r WHERE r.assessment_id = s.id) AS results_recorded,
            (SELECT count(*)::int FROM hr_applications a WHERE a.vacancy_id = s.vacancy_id AND a.stage NOT IN ('rejected', 'withdrawn')) AS candidates,
            (SELECT round(avg(r.percent), 2) FROM hr_assessment_results r WHERE r.assessment_id = s.id) AS average_percent, s.created_at
     FROM hr_assessments s JOIN hr_vacancies v ON v.id = s.vacancy_id WHERE ($1::uuid IS NULL OR s.vacancy_id = $1) ORDER BY s.created_at DESC LIMIT 500`,
    [vacancyId ?? null],
  );
}

export async function getAssessment(db: TenantDb, id: string) {
  const s = await db.maybeOne<any>('SELECT s.*, v.title AS vacancy_title FROM hr_assessments s JOIN hr_vacancies v ON v.id = s.vacancy_id WHERE s.id = $1', [id]);
  if (!s) throw notFound('Assessment');
  // Every candidate of the vacancy takes this role-specific test; those without a result show as pending.
  const candidates = await db.query(
    `SELECT a.id AS application_id, c.name AS candidate_name, a.stage, r.score, r.max_score, r.percent, r.notes, r.answers,
            CASE WHEN r.id IS NULL THEN 'pending' ELSE 'recorded' END AS result_status
     FROM hr_applications a JOIN hr_candidates c ON c.id = a.candidate_id
     LEFT JOIN hr_assessment_results r ON r.application_id = a.id AND r.assessment_id = $1
     WHERE a.vacancy_id = $2 AND (a.stage NOT IN ('rejected', 'withdrawn') OR r.id IS NOT NULL) ORDER BY r.percent DESC NULLS LAST, c.name`,
    [id, s.vacancy_id],
  );
  return { ...s, candidates };
}

export const resultInput = z.object({
  applicationId: z.uuid(),
  answers: z.array(z.object({ questionId: z.string(), answer: z.string().max(4000).optional(), score: z.coerce.number().min(0) })).max(100).optional(),
  /** Total score, when per-question answers are not entered. */
  score: z.preprocess((v) => (v === '' || v === undefined || v === null ? undefined : Number(v)), z.number().min(0).optional()),
  notes: z.string().max(4000).optional(),
});

export async function recordAssessmentResult(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, assessmentId: string, input: z.infer<typeof resultInput>) {
  const s = await db.maybeOne<any>('SELECT * FROM hr_assessments WHERE id = $1', [assessmentId]);
  if (!s) throw notFound('Assessment');
  const app = await loadApplication(db, input.applicationId);
  if (app.vacancy_id !== s.vacancy_id) throw badRequest('This candidate applied for a different vacancy than the assessment belongs to');
  let score: number;
  let answers: unknown[] = [];
  if (input.answers?.length) {
    const byId = new Map<string, any>((s.questions as any[]).map((q) => [q.id, q]));
    answers = input.answers.map((a) => {
      const q = byId.get(a.questionId);
      if (!q) throw badRequest(`Unknown question "${a.questionId}"`);
      if (a.score > q.maxScore) throw badRequest(`Score ${a.score} is above the maximum ${q.maxScore} for "${q.text}"`);
      return { questionId: a.questionId, question: q.text, answer: a.answer ?? null, score: a.score, maxScore: q.maxScore };
    });
    score = round2(input.answers.reduce((n, a) => n + a.score, 0));
  } else if (input.score !== undefined) {
    score = input.score;
  } else throw badRequest('Enter the answers with their scores, or a total score');
  if (score > s.max_score) throw badRequest(`The total ${score} is above the assessment maximum ${s.max_score}`);
  const percent = round2((score / s.max_score) * 100);
  const row = await db.one<any>(
    `INSERT INTO hr_assessment_results (company_id, assessment_id, application_id, answers, score, max_score, percent, notes, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (assessment_id, application_id) DO UPDATE SET answers = EXCLUDED.answers, score = EXCLUDED.score, max_score = EXCLUDED.max_score, percent = EXCLUDED.percent, notes = EXCLUDED.notes, recorded_by = EXCLUDED.recorded_by
     RETURNING *`,
    [db.companyId, assessmentId, input.applicationId, JSON.stringify(answers), score, s.max_score, percent, input.notes ?? null, actor.userId],
  );
  await addApplicationEvent(db, actor, app.id, { event: 'assessment_recorded', reason: `${s.title}: ${score}/${s.max_score} (${percent}%)` });
  const breakdown = await rescoreApplication(db, app.id);
  await audit(db, actor, { action: 'hr.assessment.result_recorded', entityType: 'hr_application', entityId: app.id, summary: `Assessment result recorded for ${app.candidate_name}: ${s.title} ${percent}%` });
  return { ...row, application_score: breakdown.total };
}

// ------------------------------------------------------------ interviews ------------------------------------------------------------

/** Job-related criteria of the structured scorecard (the same for every candidate of a vacancy). */
export const SCORECARD_CRITERIA = [
  { key: 'jobKnowledge', label: 'Job knowledge' },
  { key: 'problemSolving', label: 'Problem solving' },
  { key: 'communication', label: 'Communication' },
  { key: 'workExamples', label: 'Evidence from past work' },
] as const;

export const interviewInput = z.object({
  applicationId: z.uuid(),
  interviewerName: z.string().trim().min(2).max(120),
  interviewerUserId: z.uuid().optional(),
  mode: z.enum(['in_person', 'video', 'phone']).default('in_person'),
  scheduledAt: z.coerce.date(),
  location: z.string().trim().max(300).optional(),
});

export async function scheduleInterview(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, input: z.infer<typeof interviewInput>) {
  const app = await loadApplication(db, input.applicationId);
  if (['hired', 'rejected', 'withdrawn'].includes(app.stage)) throw conflict(`This application is ${app.stage}; an interview cannot be scheduled`);
  const row = await db.insert('hr_interviews', {
    application_id: app.id,
    interviewer_name: input.interviewerName,
    interviewer_user_id: input.interviewerUserId ?? null,
    mode: input.mode,
    scheduled_at: input.scheduledAt,
    location: input.location ?? null,
    created_by: actor.userId,
  });
  await addApplicationEvent(db, actor, app.id, { event: 'interview_scheduled', reason: `${input.mode.replace('_', ' ')} interview with ${input.interviewerName} on ${input.scheduledAt.toISOString()} (the candidate is told only after the invitation is approved)` });
  await audit(db, actor, { action: 'hr.interview.scheduled', entityType: 'hr_interview', entityId: row.id, summary: `Interview scheduled for ${app.candidate_name} with ${input.interviewerName}` });
  return row;
}

const rating = z.preprocess((v) => (v === '' || v === undefined || v === null ? undefined : Number(v)), z.number().min(1).max(5).optional());
export const scorecardInput = z.object({
  scorecard: z.array(z.object({ criterion: z.string().trim().min(2).max(120), rating: z.coerce.number().min(1).max(5), note: z.string().max(1000).optional() })).min(1).max(20).optional(),
  jobKnowledge: rating,
  problemSolving: rating,
  communication: rating,
  workExamples: rating,
  recommendation: z.enum(['strong_yes', 'yes', 'maybe', 'no']).optional(),
  notes: z.string().max(6000).optional(),
});

export async function recordScorecard(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, interviewId: string, input: z.infer<typeof scorecardInput>) {
  const iv = await db.maybeOne<any>('SELECT * FROM hr_interviews WHERE id = $1', [interviewId]);
  if (!iv) throw notFound('Interview');
  if (iv.status === 'cancelled') throw conflict('This interview was cancelled');
  const card = input.scorecard?.length
    ? input.scorecard
    : SCORECARD_CRITERIA.filter((c) => input[c.key] !== undefined).map((c) => ({ criterion: c.label, rating: input[c.key] as number }));
  if (card.length === 0) throw badRequest('Rate at least one criterion from 1 to 5');
  const overall = round2(card.reduce((a, c) => a + c.rating, 0) / card.length);
  const row = await db.update('hr_interviews', interviewId, { scorecard: json(card), overall_rating: overall, recommendation: input.recommendation ?? null, notes: input.notes ?? null, status: 'completed', completed_at: new Date() });
  const app = await loadApplication(db, iv.application_id);
  await addApplicationEvent(db, actor, app.id, { event: 'interview_completed', reason: `${iv.interviewer_name} rated ${overall}/5${input.recommendation ? ` (${input.recommendation.replace('_', ' ')})` : ''}` });
  const breakdown = await rescoreApplication(db, app.id);
  await audit(db, actor, { action: 'hr.interview.scorecard_recorded', entityType: 'hr_interview', entityId: interviewId, summary: `Interview scorecard recorded for ${app.candidate_name}: ${overall}/5` });
  return { ...row, application_score: breakdown.total };
}

export async function listInterviews(db: TenantDb, filter: { applicationId?: string; vacancyId?: string; status?: string } = {}) {
  return db.query(
    `SELECT i.id, i.application_id, c.name AS candidate_name, v.title AS vacancy_title, i.interviewer_name, i.mode, i.scheduled_at, i.location, i.status,
            i.overall_rating, i.recommendation, i.notes, i.scorecard, i.invite_sent_at,
            CASE WHEN i.invite_sent_at IS NOT NULL THEN 'sent'
                 WHEN EXISTS (SELECT 1 FROM approvals ap WHERE ap.action_type = 'hr.send_interview_invite' AND ap.related_id = i.id::text AND ap.status = 'pending') THEN 'awaiting_approval'
                 ELSE 'not_sent' END AS invite_status
     FROM hr_interviews i JOIN hr_applications a ON a.id = i.application_id JOIN hr_candidates c ON c.id = a.candidate_id JOIN hr_vacancies v ON v.id = a.vacancy_id
     WHERE ($1::uuid IS NULL OR i.application_id = $1) AND ($2::uuid IS NULL OR a.vacancy_id = $2) AND ($3::text IS NULL OR i.status = $3)
     ORDER BY i.scheduled_at DESC LIMIT 500`,
    [filter.applicationId ?? null, filter.vacancyId ?? null, filter.status ?? null],
  );
}

export async function setInterviewStatus(db: TenantDb, actor: Actor, id: string, status: 'cancelled' | 'no_show', reason?: string) {
  const iv = await db.maybeOne<any>('SELECT * FROM hr_interviews WHERE id = $1', [id]);
  if (!iv) throw notFound('Interview');
  if (iv.status !== 'scheduled') throw conflict(`This interview is already ${iv.status}`);
  const row = await db.update('hr_interviews', id, { status });
  await addApplicationEvent(db, actor, iv.application_id, { event: `interview_${status}`, reason: reason ?? null });
  await audit(db, actor, { action: `hr.interview.${status}`, entityType: 'hr_interview', entityId: id, summary: `Interview marked ${status.replace('_', ' ')}${reason ? ` — ${reason}` : ''}` });
  return { ...row, note: status === 'cancelled' && iv.invite_sent_at ? 'The candidate was already invited. Telling them about the cancellation is an external message and needs its own approval.' : undefined };
}
