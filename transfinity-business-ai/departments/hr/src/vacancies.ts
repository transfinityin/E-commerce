import { z } from 'zod';
import { badRequest, conflict, hashPayload, notFound, type Actor } from '@transfinity/shared';
import { audit, json, type TenantDb } from '@transfinity/database';
import { DEFAULT_WEIGHTS, EMPLOYMENT_TYPE_LABELS, draftJobDescription, fairnessCheck, normaliseWeights, parseSkills, type FairnessFlag } from './scoring';
import { money } from './common';

export const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'contract', 'internship', 'temporary'] as const;

/** '' / null → null, numbers and numeric strings → number (forms send strings). */
export const numOrNull = (min: number, max: number) =>
  z.preprocess((v) => (v === '' || v === null ? null : v === undefined ? undefined : Number(v)), z.number().min(min).max(max).nullable().optional());
export const skillList = z.preprocess((v) => (v === undefined ? undefined : parseSkills(v as any)), z.array(z.string()).max(40).optional());
export const boolish = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().optional());

export const vacancyFields = {
  title: z.string().trim().min(2).max(160),
  department: z.string().trim().min(1).max(80).optional(),
  location: z.string().trim().max(160).optional(),
  employmentType: z.enum(EMPLOYMENT_TYPES).optional(),
  openings: z.coerce.number().int().min(1).max(500).optional(),
  salaryMin: numOrNull(0, 1e10),
  salaryMax: numOrNull(0, 1e10),
  salaryPeriod: z.enum(['month', 'year']).optional(),
  showSalary: boolish,
  description: z.string().max(20000).optional(),
  mustHave: skillList,
  niceToHave: skillList,
  minExperienceYears: numOrNull(0, 60),
  education: z.string().trim().max(200).nullable().optional(),
  weights: z.object({ skills: z.coerce.number().min(0), experience: z.coerce.number().min(0), assessment: z.coerce.number().min(0), interview: z.coerce.number().min(0) }).partial().optional(),
  // Flat alternatives for simple forms.
  weightSkills: numOrNull(0, 100),
  weightExperience: numOrNull(0, 100),
  weightAssessment: numOrNull(0, 100),
  weightInterview: numOrNull(0, 100),
};
export const vacancyCreateInput = z.object(vacancyFields);
export const vacancyUpdateInput = z.object({ ...vacancyFields, title: vacancyFields.title.optional() });
export type VacancyInput = z.infer<typeof vacancyUpdateInput>;

function weightsFrom(input: VacancyInput, current?: any) {
  const flat = { skills: input.weightSkills, experience: input.weightExperience, assessment: input.weightAssessment, interview: input.weightInterview };
  const given = Object.fromEntries(Object.entries({ ...flat, ...(input.weights ?? {}) }).filter(([, v]) => v !== undefined && v !== null));
  if (Object.keys(given).length === 0) return undefined;
  return normaliseWeights({ ...(current ?? DEFAULT_WEIGHTS), ...given });
}

export function salaryRangeText(v: any, currency: string): string | null {
  const per = `per ${v.salary_period}`;
  if (v.salary_min !== null && v.salary_max !== null) return v.salary_min === v.salary_max ? `${money(v.salary_min, currency)} ${per}` : `${money(v.salary_min, currency)} – ${money(v.salary_max, currency)} ${per}`;
  if (v.salary_min !== null) return `From ${money(v.salary_min, currency)} ${per}`;
  if (v.salary_max !== null) return `Up to ${money(v.salary_max, currency)} ${per}`;
  return null;
}

/** The public-facing wording of a vacancy; publishing is approved for exactly this content. */
export function publicContent(v: any) {
  return {
    title: v.title,
    department: v.department,
    location: v.location,
    employmentType: v.employment_type,
    description: v.description,
    mustHave: v.must_have,
    niceToHave: v.nice_to_have,
    minExperienceYears: v.min_experience_years,
    education: v.education,
    salary: v.show_salary ? [v.salary_min, v.salary_max, v.salary_period] : null,
  };
}
export const contentHash = (v: any): string => hashPayload(publicContent(v));

export function vacancyFairness(v: any): FairnessFlag[] {
  return fairnessCheck([
    { field: 'title', text: v.title },
    { field: 'description', text: v.description },
    { field: 'must-have skills', text: (v.must_have ?? []).join('\n') },
    { field: 'nice-to-have skills', text: (v.nice_to_have ?? []).join('\n') },
    { field: 'education', text: v.education },
  ]);
}

export async function loadVacancy(db: TenantDb, id: string): Promise<any> {
  const v = await db.maybeOne<any>('SELECT * FROM hr_vacancies WHERE id = $1', [id]);
  if (!v) throw notFound('Vacancy');
  return v;
}

export async function createVacancy(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, input: z.infer<typeof vacancyCreateInput>) {
  if (input.salaryMin != null && input.salaryMax != null && input.salaryMax < input.salaryMin) throw badRequest('The top of the salary range is below the bottom');
  const row = await db.insert('hr_vacancies', {
    title: input.title,
    department: input.department ?? 'General',
    location: input.location ?? '',
    employment_type: input.employmentType ?? 'full_time',
    openings: input.openings ?? 1,
    salary_min: input.salaryMin ?? null,
    salary_max: input.salaryMax ?? null,
    salary_period: input.salaryPeriod ?? 'month',
    show_salary: input.showSalary ?? true,
    description: input.description ?? '',
    must_have: json(input.mustHave ?? []),
    nice_to_have: json(input.niceToHave ?? []),
    min_experience_years: input.minExperienceYears ?? null,
    education: input.education ?? null,
    weights: weightsFrom(input) ?? DEFAULT_WEIGHTS,
    created_by: actor.userId,
  });
  await audit(db, actor, { action: 'hr.vacancy.created', entityType: 'hr_vacancy', entityId: row.id, summary: `Vacancy drafted: ${row.title}` });
  return decorate(row);
}

const PUBLIC_KEYS: (keyof VacancyInput)[] = ['title', 'department', 'location', 'employmentType', 'description', 'mustHave', 'niceToHave', 'minExperienceYears', 'education', 'salaryMin', 'salaryMax', 'salaryPeriod', 'showSalary'];

export async function updateVacancy(db: TenantDb, actor: Actor, id: string, input: VacancyInput) {
  const v = await loadVacancy(db, id);
  if (v.published && PUBLIC_KEYS.some((k) => input[k] !== undefined)) {
    throw conflict('This vacancy is live on the careers page. Unpublish it first — changed public wording needs a new publishing approval.');
  }
  const min = input.salaryMin === undefined ? v.salary_min : input.salaryMin;
  const max = input.salaryMax === undefined ? v.salary_max : input.salaryMax;
  if (min != null && max != null && max < min) throw badRequest('The top of the salary range is below the bottom');
  const row = await db.update('hr_vacancies', id, {
    title: input.title,
    department: input.department,
    location: input.location,
    employment_type: input.employmentType,
    openings: input.openings,
    salary_min: input.salaryMin,
    salary_max: input.salaryMax,
    salary_period: input.salaryPeriod,
    show_salary: input.showSalary,
    description: input.description,
    must_have: input.mustHave === undefined ? undefined : json(input.mustHave),
    nice_to_have: input.niceToHave === undefined ? undefined : json(input.niceToHave),
    min_experience_years: input.minExperienceYears,
    education: input.education,
    weights: weightsFrom(input, v.weights),
  });
  await audit(db, actor, { action: 'hr.vacancy.updated', entityType: 'hr_vacancy', entityId: id, summary: `Vacancy updated: ${row!.title}`, data: { fields: Object.keys(input).filter((k) => (input as any)[k] !== undefined) } });
  return decorate(row);
}

function decorate(v: any) {
  const flags = vacancyFairness(v);
  return { ...v, fairness_flags: flags, fairness_ok: !flags.some((f) => f.severity === 'block') };
}

const COUNTS_SQL = `
  (SELECT count(*)::int FROM hr_applications a WHERE a.vacancy_id = v.id) AS applications,
  (SELECT count(*)::int FROM hr_applications a WHERE a.vacancy_id = v.id AND a.stage IN ('applied','screening','assessment','interview','shortlisted')) AS in_progress,
  (SELECT ap.status FROM approvals ap WHERE ap.action_type = 'hr.publish_vacancy' AND ap.related_type = 'hr_vacancy' AND ap.related_id = v.id::text ORDER BY ap.created_at DESC LIMIT 1) AS publish_request`;

export async function listVacancies(db: TenantDb, filter: { status?: string } = {}) {
  const rows = await db.query<any>(`SELECT v.*, ${COUNTS_SQL} FROM hr_vacancies v WHERE ($1::text IS NULL OR v.status = $1) ORDER BY (v.status = 'open') DESC, v.created_at DESC LIMIT 500`, [filter.status ?? null]);
  return rows.map((v) => ({ ...v, visibility: v.published ? 'published' : v.publish_request === 'pending' ? 'awaiting_approval' : 'internal' }));
}

export async function getVacancy(db: TenantDb, id: string, currency: string) {
  const v = await db.maybeOne<any>(`SELECT v.*, ${COUNTS_SQL} FROM hr_vacancies v WHERE v.id = $1`, [id]);
  if (!v) throw notFound('Vacancy');
  const stages = await db.query('SELECT stage, count(*)::int AS count FROM hr_applications WHERE vacancy_id = $1 GROUP BY stage ORDER BY stage', [id]);
  const assessments = await db.query('SELECT id, title, max_score, jsonb_array_length(questions) AS questions FROM hr_assessments WHERE vacancy_id = $1 ORDER BY created_at', [id]);
  return { ...decorate(v), salary_range: salaryRangeText(v, currency), stages, assessments };
}

export function draftDescriptionFor(v: any, companyName: string, currency: string): string {
  return draftJobDescription(
    {
      title: v.title,
      department: v.department,
      location: v.location,
      employmentType: v.employment_type,
      openings: v.openings,
      mustHave: v.must_have ?? [],
      niceToHave: v.nice_to_have ?? [],
      minExperienceYears: v.min_experience_years,
      education: v.education,
      salaryText: v.show_salary ? salaryRangeText(v, currency) : null,
    },
    companyName,
  );
}

/** Open a vacancy for internal use (manual candidates). It is NOT shown on the careers page. */
export async function openVacancy(db: TenantDb, actor: Actor, id: string) {
  const v = await loadVacancy(db, id);
  if (v.status === 'open') return decorate(v);
  const row = await db.update('hr_vacancies', id, { status: 'open', opened_at: v.opened_at ?? new Date(), closed_at: null });
  await audit(db, actor, { action: 'hr.vacancy.opened', entityType: 'hr_vacancy', entityId: id, summary: `Vacancy opened internally (not published): ${v.title}` });
  return decorate(row);
}

export async function unpublishVacancy(db: TenantDb, actor: Actor, id: string) {
  const v = await loadVacancy(db, id);
  if (!v.published) return decorate(v);
  const row = await db.update('hr_vacancies', id, { published: false });
  await audit(db, actor, { action: 'hr.vacancy.unpublished', entityType: 'hr_vacancy', entityId: id, summary: `Vacancy taken off the careers page: ${v.title}` });
  return decorate(row);
}

export async function closeVacancy(db: TenantDb, actor: Actor, id: string, reason?: string) {
  const v = await loadVacancy(db, id);
  if (v.status === 'closed') return decorate(v);
  const row = await db.update('hr_vacancies', id, { status: 'closed', published: false, closed_at: new Date() });
  await audit(db, actor, { action: 'hr.vacancy.closed', entityType: 'hr_vacancy', entityId: id, summary: `Vacancy closed: ${v.title}${reason ? ` — ${reason}` : ''}. Candidates in the pipeline were not rejected by this.` });
  return decorate(row);
}

/** Shape served to the public careers page. Only public wording — never internal fields. */
export function toPublicJob(v: any, currency: string) {
  return {
    id: v.id,
    title: v.title,
    department: v.department,
    location: v.location,
    employmentType: EMPLOYMENT_TYPE_LABELS[v.employment_type] ?? v.employment_type,
    description: v.description,
    requirements: {
      mustHave: v.must_have ?? [],
      niceToHave: v.nice_to_have ?? [],
      minExperienceYears: v.min_experience_years ?? null,
      education: v.education ?? null,
    },
    salaryRange: v.show_salary ? salaryRangeText(v, currency) : null,
    postedAt: new Date(v.published_at ?? v.created_at).toISOString(),
  };
}
