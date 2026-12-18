import { z } from 'zod';
import { badRequest, conflict, notFound, type Actor } from '@transfinity/shared';
import { audit, type TenantDb } from '@transfinity/database';
import { getSettings } from './common';
import { EMPLOYMENT_TYPES, numOrNull } from './vacancies';

/** Used when the company has not saved its own onboarding checklist in HR settings. */
export const DEFAULT_ONBOARDING = [
  'Collect the signed offer / appointment letter',
  'Collect identity and address proof',
  'Collect bank details for salary payment',
  'Create work accounts and give system access',
  'Introduce the reporting manager and the team',
  'Explain company policies, working hours and leave rules',
  'Agree the goals for the first week',
];

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date format YYYY-MM-DD');
const optDate = z.preprocess((v) => (v === '' || v === null ? null : v), dateStr.nullable().optional());
const optUuid = z.preprocess((v) => (v === '' || v === null ? null : v), z.uuid().nullable().optional());
const optText = (max: number) => z.preprocess((v) => (v === '' ? null : v), z.string().trim().max(max).nullable().optional());

export const employeeInput = z.object({
  code: z.string().trim().min(1).max(40).optional(),
  name: z.string().trim().min(2).max(120),
  email: z.preprocess((v) => (v === '' ? null : v), z.email().max(200).nullable().optional()),
  phone: optText(30),
  department: z.string().trim().min(1).max(80).optional(),
  designation: z.string().trim().max(120).optional(),
  managerId: optUuid,
  joinDate: optDate,
  employmentType: z.enum(EMPLOYMENT_TYPES).optional(),
  salary: numOrNull(0, 1e10),
  salaryPeriod: z.enum(['month', 'year']).optional(),
  userId: optUuid,
});
/** Fields that can be corrected directly. Salary, designation, department and status change only through hr.change_employment. */
export const employeeUpdateInput = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  email: z.preprocess((v) => (v === '' ? null : v), z.email().max(200).nullable().optional()),
  phone: optText(30),
  managerId: optUuid,
  joinDate: optDate,
  employmentType: z.enum(EMPLOYMENT_TYPES).optional(),
  userId: optUuid,
});

export async function nextEmployeeCode(db: TenantDb): Promise<string> {
  const row = await db.one<{ n: number }>("SELECT coalesce(max((substring(code from '^EMP-(\\d+)$'))::int), 0) + 1 AS n FROM hr_employees");
  return `EMP-${String(row.n).padStart(4, '0')}`;
}

async function assertLinks(db: TenantDb, input: { managerId?: string | null; userId?: string | null }, selfId?: string) {
  if (input.managerId) {
    if (input.managerId === selfId) throw badRequest('An employee cannot be their own manager');
    if (!(await db.maybeOne('SELECT 1 FROM hr_employees WHERE id = $1', [input.managerId]))) throw badRequest('The selected manager is not an employee of this company');
  }
  if (input.userId) {
    if (!(await db.maybeOne('SELECT 1 FROM users WHERE id = $1', [input.userId]))) throw badRequest('The selected login does not belong to this company');
    const taken = await db.maybeOne<any>('SELECT id, name FROM hr_employees WHERE user_id = $1 AND id IS DISTINCT FROM $2', [input.userId, selfId ?? null]);
    if (taken) throw conflict(`That login is already linked to ${taken.name}`);
  }
}

export async function createOnboardingChecklist(db: TenantDb, employeeId: string): Promise<number> {
  const settings = await getSettings(db);
  const items = settings.onboardingTemplate.length ? settings.onboardingTemplate : DEFAULT_ONBOARDING;
  await db.exec(
    'INSERT INTO hr_onboarding_items (company_id, employee_id, title, sort) SELECT $1, $2, t.title, t.ord::int FROM unnest($3::text[]) WITH ORDINALITY AS t(title, ord)',
    [db.companyId, employeeId, items],
  );
  return items.length;
}

/**
 * Create an employee record. Direct use is for recording people who already work here;
 * turning a candidate into an employee passes `hire` and only works inside the approved hr.hire_candidate action.
 */
export async function createEmployee(
  db: TenantDb,
  actor: Actor,
  input: z.infer<typeof employeeInput>,
  hire?: { applicationId: string; approvalId: string },
) {
  await assertLinks(db, input);
  const code = input.code ?? (await nextEmployeeCode(db));
  if (await db.maybeOne('SELECT 1 FROM hr_employees WHERE code = $1', [code])) throw conflict(`Employee code ${code} is already in use`);
  const row = await db.insert('hr_employees', {
    code,
    name: input.name,
    email: input.email?.toLowerCase() ?? null,
    phone: input.phone ?? null,
    department: input.department ?? 'General',
    designation: input.designation ?? '',
    manager_id: input.managerId ?? null,
    join_date: input.joinDate ?? null,
    employment_type: input.employmentType ?? 'full_time',
    salary: input.salary ?? null,
    salary_period: input.salaryPeriod ?? 'month',
    user_id: input.userId ?? null,
    application_id: hire?.applicationId ?? null,
    hire_approval_id: hire?.approvalId ?? null,
    created_by: actor.kind === 'user' ? actor.userId : null,
  });
  const checklist = await createOnboardingChecklist(db, row.id);
  await audit(db, actor, { action: 'hr.employee.created', entityType: 'hr_employee', entityId: row.id, summary: `Employee record created: ${row.name} (${row.code})${hire ? ' — hired from the recruitment pipeline' : ''}; onboarding checklist with ${checklist} item(s)` });
  return row;
}

export async function loadEmployee(db: TenantDb, id: string): Promise<any> {
  const e = await db.maybeOne<any>('SELECT * FROM hr_employees WHERE id = $1', [id]);
  if (!e) throw notFound('Employee');
  return e;
}

export async function updateEmployee(db: TenantDb, actor: Actor, id: string, input: z.infer<typeof employeeUpdateInput>) {
  await loadEmployee(db, id);
  await assertLinks(db, input, id);
  const row = await db.update('hr_employees', id, {
    name: input.name,
    email: input.email === undefined ? undefined : (input.email?.toLowerCase() ?? null),
    phone: input.phone,
    manager_id: input.managerId,
    join_date: input.joinDate,
    employment_type: input.employmentType,
    user_id: input.userId,
  });
  await audit(db, actor, { action: 'hr.employee.updated', entityType: 'hr_employee', entityId: id, summary: `Employee profile updated: ${row!.name}`, data: { fields: Object.keys(input).filter((k) => (input as any)[k] !== undefined) } });
  return row;
}
