import { z } from 'zod';
import { AppError, badRequest, notFound } from '@transfinity/shared';
import { isUuid, withTenant, type TenantDb } from '@transfinity/database';
import { resolveCompanyBySlug, type RouteKit } from '@transfinity/department-kit';
import { CAREERS_ACTOR } from './common';
import { applicationForm, submitApplication } from './applications';
import { createAppeal } from './shortlist';
import { toPublicJob } from './vacancies';

/**
 * PUBLIC CAREERS ENDPOINTS (no sign-in). The tenant comes from the company slug; everything
 * runs inside that company's row-level-security scope, only for companies whose careers page
 * is enabled, and only open + published vacancies are ever exposed.
 */
async function inCareersTenant<T>(slug: unknown, fn: (db: TenantDb, company: { id: string; name: string; currency: string }) => Promise<T>): Promise<T> {
  const company = typeof slug === 'string' ? await resolveCompanyBySlug(slug) : null;
  if (!company || !company.careersEnabled) throw notFound('Careers page');
  return withTenant(company.id, async (db) => {
    const dept = await db.maybeOne<{ enabled: boolean }>("SELECT enabled FROM company_departments WHERE department_id = 'hr'");
    if (dept && !dept.enabled) throw notFound('Careers page');
    const c = await db.one<{ currency: string }>('SELECT currency FROM companies WHERE id = $1', [company.id]);
    return fn(db, { id: company.id, name: company.name, currency: c.currency });
  });
}

async function publishedVacancy(db: TenantDb, id: unknown): Promise<any> {
  const v = isUuid(id) ? await db.maybeOne<any>("SELECT * FROM hr_vacancies WHERE id = $1 AND status = 'open' AND published", [id]) : null;
  if (!v) throw notFound('Job');
  return v;
}

const appealBody = z.object({
  email: z.email('Please enter the email address you applied with').max(200),
  message: z.string().trim().min(10, 'Please tell us what should be reviewed or corrected').max(4000),
});

export function publicRoutes(kit: RouteKit): void {
  kit.publicRoute({
    method: 'GET',
    path: '/public/:slug/jobs',
    rateLimit: 60,
    handler: ({ params }) =>
      inCareersTenant(params.slug, async (db, company) => {
        const rows = await db.query<any>("SELECT * FROM hr_vacancies WHERE status = 'open' AND published ORDER BY published_at DESC LIMIT 200");
        return { company: { name: company.name }, jobs: rows.map((v) => toPublicJob(v, company.currency)) };
      }),
  });

  kit.publicRoute({
    method: 'GET',
    path: '/public/:slug/jobs/:id',
    rateLimit: 60,
    handler: ({ params }) => inCareersTenant(params.slug, async (db, company) => toPublicJob(await publishedVacancy(db, params.id), company.currency)),
  });

  kit.publicRoute({
    method: 'POST',
    path: '/public/:slug/jobs/:id/apply',
    upload: true,
    rateLimit: 10,
    async handler({ params, file, req }) {
      const raw = (file?.fields ?? (req.body as Record<string, unknown>) ?? {}) as Record<string, unknown>;
      const form = applicationForm.safeParse(raw);
      if (!form.success) throw badRequest(form.error.issues[0]?.message ?? 'Please check the application form', { fields: form.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })) });
      return inCareersTenant(params.slug, async (db, company) => {
        const vacancy = await publishedVacancy(db, params.id);
        const out = await submitApplication(db, CAREERS_ACTOR, vacancy, { ...form.data, phone: form.data.phone || null, source: 'careers_page', file: file && file.data.length ? file : null });
        return {
          applicationId: out.application.id as string,
          reference: out.application.reference as string,
          message: `Thank you, ${out.candidate.name}. ${company.name} received your application for ${vacancy.title}. Keep your reference ${out.application.reference}: you can use it to ask for a review or to correct your details. Applications are compared only on job-related criteria and every decision is made by a person.`,
        };
      });
    },
  });

  kit.publicRoute({
    method: 'POST',
    path: '/public/:slug/applications/:reference/appeal',
    rateLimit: 5,
    async handler({ params, body }) {
      const parsed = appealBody.safeParse(body ?? {});
      if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Please check the form');
      const reference = String(params.reference ?? '').trim().toUpperCase();
      if (!/^APP-[A-Z0-9]{4,16}$/.test(reference)) throw new AppError('not_found', 'We could not find an application with that reference and email address', 404);
      return inCareersTenant(params.slug, async (db, company) => {
        const app = await db.maybeOne<any>(
          `SELECT a.id, a.reference, c.name AS candidate_name, v.title AS vacancy_title
           FROM hr_applications a JOIN hr_candidates c ON c.id = a.candidate_id JOIN hr_vacancies v ON v.id = a.vacancy_id
           WHERE a.reference = $1 AND lower(c.email) = $2`,
          [reference, parsed.data.email.trim().toLowerCase()],
        );
        // Same answer whether the reference or the email is wrong, so the form cannot be used to probe for applicants.
        if (!app) throw new AppError('not_found', 'We could not find an application with that reference and email address', 404);
        const appeal = await createAppeal(db, app, parsed.data.email.trim().toLowerCase(), parsed.data.message);
        return { ok: true, appealId: appeal.id as string, message: `Your request was recorded. A person at ${company.name} will review your application for ${app.vacancy_title} again and reply to you.` };
      });
    },
  });
}
