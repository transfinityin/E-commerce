import { z } from 'zod';
import { audit, notify } from '@transfinity/database';
import { queueOutboundMessage, verifyOutboundMessages, type ActionHandler } from '@transfinity/approval-engine';
import { ACTIVE_STAGES, SYSTEM_ACTOR, addApplicationEvent, deciderName } from './common';
import { loadApplication } from './applications';
import { createEmployee } from './employees';
import { DEFAULT_REJECTION_TEMPLATE, fillTemplate } from './shortlist';
import { EMPLOYMENT_TYPES, contentHash, loadVacancy, vacancyFairness } from './vacancies';

const isActive = (stage: string) => (ACTIVE_STAGES as readonly string[]).includes(stage);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const channel = z.enum(['email', 'whatsapp']);

export const publishPayload = z.object({ vacancyId: z.uuid(), contentHash: z.string().min(16) });
export const invitePayload = z.object({ interviewId: z.uuid(), channel, message: z.string().min(10).max(4000) });
export const offerPayload = z.object({
  applicationId: z.uuid(),
  salary: z.number().positive(),
  salaryPeriod: z.enum(['month', 'year']),
  startDate: date.optional(),
  channel,
  message: z.string().min(10).max(6000),
});
export const hirePayload = z.object({
  applicationId: z.uuid(),
  joinDate: date.optional(),
  salary: z.number().nonnegative().optional(),
  salaryPeriod: z.enum(['month', 'year']).optional(),
  designation: z.string().min(1).max(120).optional(),
  department: z.string().min(1).max(80).optional(),
  employmentType: z.enum(EMPLOYMENT_TYPES).optional(),
  managerId: z.uuid().optional(),
});
export const rejectPayload = z.object({
  rejections: z
    .array(z.object({ applicationId: z.uuid(), reason: z.string().trim().min(5, 'Give the job-related reason for each rejection').max(1000) }))
    .min(1)
    .max(50)
    .refine((list) => new Set(list.map((r) => r.applicationId)).size === list.length, 'An application is listed twice'),
  sendMessage: z.boolean().default(true),
  channel: channel.default('email'),
  /** Message sent to each candidate; {name} {role} {company} {reference} are filled in. The internal reason is not sent. */
  messageTemplate: z.string().min(20).max(4000).default(DEFAULT_REJECTION_TEMPLATE),
});

export const recruitmentActions: ActionHandler[] = [
  {
    type: 'hr.publish_vacancy',
    department: 'hr',
    title: 'Publish a vacancy on the public careers page',
    description: 'Make one vacancy, with exactly the approved wording, visible to the public and open for applications.',
    riskLevel: 'medium',
    payload: publishPayload,
    async execute({ db, approval, payload }) {
      const v = await loadVacancy(db, payload.vacancyId);
      if (v.status === 'closed') throw new Error('The vacancy is closed and cannot be published');
      if (contentHash(v) !== payload.contentHash) throw new Error('The vacancy wording changed after this approval was requested. Request publishing again so the current text is approved.');
      const blocking = vacancyFairness(v).filter((f) => f.severity === 'block');
      if (blocking.length) throw new Error(`The job description contains discriminatory wording (${blocking.map((f) => `"${f.match}"`).join(', ')}) and cannot be published`);
      const company = await db.one<{ careers_enabled: boolean; slug: string }>('SELECT careers_enabled, slug FROM companies WHERE id = $1', [db.companyId]);
      await db.update('hr_vacancies', v.id, { status: 'open', published: true, published_at: new Date(), publish_approval_id: approval.id, opened_at: v.opened_at ?? new Date(), closed_at: null });
      await audit(db, SYSTEM_ACTOR, { action: 'hr.vacancy.published', entityType: 'hr_vacancy', entityId: v.id, summary: `Vacancy published on the careers page under approval ${approval.id}: ${v.title}` });
      return { vacancyId: v.id, published: true, careersPageEnabled: company.careers_enabled, careersSlug: company.slug };
    },
    async verify({ db, payload, result }) {
      const row = await db.maybeOne('SELECT 1 FROM hr_vacancies WHERE id = $1 AND published AND status = $2', [payload.vacancyId, 'open']);
      if (!row) return { verified: false, details: 'The vacancy is not marked as published.' };
      return { verified: true, details: result.careersPageEnabled ? 'The vacancy is open and listed on the public careers page.' : 'The vacancy is marked published, but the careers page is switched off in settings, so the public cannot see it yet.' };
    },
  } satisfies ActionHandler<z.infer<typeof publishPayload>>,

  {
    type: 'hr.send_interview_invite',
    department: 'hr',
    title: 'Send an interview invitation',
    description: 'Send one candidate the invitation for one scheduled interview by email or WhatsApp.',
    riskLevel: 'low',
    payload: invitePayload,
    async execute({ db, approval, payload }) {
      const iv = await db.maybeOne<any>('SELECT * FROM hr_interviews WHERE id = $1', [payload.interviewId]);
      if (!iv) throw new Error('The interview no longer exists');
      if (iv.status !== 'scheduled') throw new Error(`The interview is ${iv.status}; no invitation was sent`);
      const app = await loadApplication(db, iv.application_id);
      if (['hired', 'rejected', 'withdrawn'].includes(app.stage)) throw new Error(`The application is ${app.stage}; no invitation was sent`);
      const to = payload.channel === 'email' ? app.candidate_email : app.candidate_phone;
      if (!to) throw new Error(`The candidate has no ${payload.channel === 'email' ? 'email address' : 'phone number'} on file`);
      const { messageId } = await queueOutboundMessage(db, approval, { channel: payload.channel, to, toName: app.candidate_name, subject: `Interview invitation — ${app.vacancy_title}`, body: payload.message, relatedType: 'hr_application', relatedId: app.id });
      await db.update('hr_interviews', iv.id, { invite_approval_id: approval.id, invite_sent_at: new Date() });
      await addApplicationEvent(db, SYSTEM_ACTOR, app.id, { event: 'interview_invite_sent', reason: `Invitation queued by ${payload.channel}`, approvalId: approval.id, actorName: await deciderName(db, approval) });
      return { messageId, interviewId: iv.id, applicationId: app.id };
    },
    verify: ({ db, approval }) => verifyOutboundMessages(db, approval.id, 1),
  } satisfies ActionHandler<z.infer<typeof invitePayload>>,

  {
    type: 'hr.send_offer',
    department: 'hr',
    title: 'Send a job offer',
    description: 'Send one candidate a job offer with the approved salary and wording. Affects only that candidate.',
    riskLevel: 'high',
    payload: offerPayload,
    amountOf: (p) => (p.salaryPeriod === 'year' ? p.salary : p.salary * 12),
    async execute({ db, approval, payload }) {
      const app = await loadApplication(db, payload.applicationId);
      if (!isActive(app.stage)) throw new Error(`${app.candidate_name}'s application is ${app.stage}; an offer cannot be sent`);
      const to = payload.channel === 'email' ? app.candidate_email : app.candidate_phone;
      if (!to) throw new Error(`The candidate has no ${payload.channel === 'email' ? 'email address' : 'phone number'} on file`);
      const offer = await db.insert('hr_offers', { approval_id: approval.id, application_id: app.id, salary: payload.salary, salary_period: payload.salaryPeriod, start_date: payload.startDate ?? null, channel: payload.channel, message: payload.message });
      await db.exec("UPDATE hr_applications SET stage = 'offered', decision_approval_id = $2 WHERE id = $1", [app.id, approval.id]);
      await addApplicationEvent(db, SYSTEM_ACTOR, app.id, { event: 'offer_sent', fromStage: app.stage, toStage: 'offered', reason: approval.decisionNote ?? 'Offer approved by the Founder', approvalId: approval.id, actorName: await deciderName(db, approval) });
      const { messageId } = await queueOutboundMessage(db, approval, { channel: payload.channel, to, toName: app.candidate_name, subject: `Job offer — ${app.vacancy_title}`, body: payload.message, relatedType: 'hr_application', relatedId: app.id });
      await audit(db, SYSTEM_ACTOR, { action: 'hr.offer.sent', entityType: 'hr_application', entityId: app.id, summary: `Offer for ${app.vacancy_title} queued to ${app.candidate_name} under approval ${approval.id}` });
      return { offerId: offer.id, messageId, applicationId: app.id };
    },
    async verify({ db, approval, result }) {
      const offer = await db.maybeOne("SELECT 1 FROM hr_offers o JOIN hr_applications a ON a.id = o.application_id WHERE o.id = $1 AND a.stage = 'offered'", [result.offerId]);
      if (!offer) return { verified: false, details: 'The offer record was not found.' };
      return verifyOutboundMessages(db, approval.id, 1);
    },
  } satisfies ActionHandler<z.infer<typeof offerPayload>>,

  {
    type: 'hr.hire_candidate',
    department: 'hr',
    title: 'Hire a candidate',
    description: 'Create the employee record and onboarding checklist for one candidate and mark the application as hired.',
    riskLevel: 'high',
    payload: hirePayload,
    amountOf: (p) => (p.salary === undefined ? null : p.salaryPeriod === 'year' ? p.salary : p.salary * 12),
    async execute({ db, approval, payload }) {
      const app = await loadApplication(db, payload.applicationId);
      if (!isActive(app.stage) && app.stage !== 'offered') throw new Error(`${app.candidate_name}'s application is ${app.stage}; they cannot be hired from it`);
      const offer = await db.maybeOne<any>("SELECT * FROM hr_offers WHERE application_id = $1 AND status IN ('sent', 'accepted') ORDER BY created_at DESC LIMIT 1", [app.id]);
      const employee = await createEmployee(
        db,
        SYSTEM_ACTOR,
        {
          name: app.candidate_name,
          email: app.candidate_email,
          phone: app.candidate_phone,
          department: payload.department ?? app.vacancy_department,
          designation: payload.designation ?? app.vacancy_title,
          employmentType: payload.employmentType ?? app.vacancy_employment_type,
          managerId: payload.managerId ?? null,
          joinDate: payload.joinDate ?? offer?.start_date ?? null,
          salary: payload.salary ?? offer?.salary ?? null,
          salaryPeriod: payload.salaryPeriod ?? offer?.salary_period ?? app.vacancy_salary_period,
        },
        { applicationId: app.id, approvalId: approval.id },
      );
      await db.exec("UPDATE hr_applications SET stage = 'hired', decision_approval_id = $2 WHERE id = $1", [app.id, approval.id]);
      if (offer?.status === 'sent') await db.exec("UPDATE hr_offers SET status = 'accepted', responded_at = now() WHERE id = $1", [offer.id]);
      const vacancy = await db.one<any>('UPDATE hr_vacancies SET filled = filled + 1 WHERE id = $1 RETURNING title, openings, filled', [app.vacancy_id]);
      await addApplicationEvent(db, SYSTEM_ACTOR, app.id, { event: 'hired', fromStage: app.stage, toStage: 'hired', reason: approval.decisionNote ?? 'Hiring approved by the Founder', approvalId: approval.id, actorName: await deciderName(db, approval) });
      await notify(db, {
        kind: 'hr.candidate.hired',
        audience: 'managers',
        severity: 'success',
        title: `${app.candidate_name} was hired as ${employee.designation}`,
        body: `Employee ${employee.code} created with an onboarding checklist.${vacancy.filled >= vacancy.openings ? ` All ${vacancy.openings} opening(s) for ${vacancy.title} are now filled — close the vacancy when you are ready. The other candidates were not rejected automatically.` : ''}`,
        link: '/app/departments/hr',
        data: { employeeId: employee.id, applicationId: app.id },
      });
      return { employeeId: employee.id, employeeCode: employee.code, applicationId: app.id, vacancyFilled: vacancy.filled, vacancyOpenings: vacancy.openings };
    },
    async verify({ db, result }) {
      const row = await db.maybeOne<any>(
        "SELECT (SELECT count(*)::int FROM hr_onboarding_items o WHERE o.employee_id = e.id) AS items FROM hr_employees e JOIN hr_applications a ON a.id = e.application_id WHERE e.id = $1 AND a.stage = 'hired'",
        [result.employeeId],
      );
      return row ? { verified: true, details: `Employee ${result.employeeCode} exists with ${row.items} onboarding item(s); the application is marked hired.` } : { verified: false, details: 'The employee record was not found.' };
    },
  } satisfies ActionHandler<z.infer<typeof hirePayload>>,

  {
    type: 'hr.reject_candidates',
    department: 'hr',
    title: 'Reject candidates',
    description: 'Close the listed applications, each with its stated reason, and send each of those candidates the rejection message. No other application is touched.',
    riskLevel: 'high',
    payload: rejectPayload,
    async execute({ db, approval, payload }) {
      const company = await db.one<{ name: string }>('SELECT name FROM companies WHERE id = $1', [db.companyId]);
      const who = await deciderName(db, approval);
      const rejected: string[] = [];
      let messages = 0;
      for (const r of payload.rejections) {
        const app = await loadApplication(db, r.applicationId);
        if (!isActive(app.stage)) throw new Error(`${app.candidate_name}'s application is ${app.stage} and cannot be rejected; nothing in this request was carried out`);
        await db.exec("UPDATE hr_applications SET stage = 'rejected', rejection_reason = $2, decision_approval_id = $3 WHERE id = $1", [app.id, r.reason, approval.id]);
        await addApplicationEvent(db, SYSTEM_ACTOR, app.id, { event: 'rejected', fromStage: app.stage, toStage: 'rejected', reason: r.reason, approvalId: approval.id, actorName: who });
        const to = payload.channel === 'email' ? app.candidate_email : app.candidate_phone;
        if (payload.sendMessage && to) {
          await queueOutboundMessage(db, approval, {
            channel: payload.channel,
            to,
            toName: app.candidate_name,
            subject: `Your application for ${app.vacancy_title}`,
            body: fillTemplate(payload.messageTemplate, { name: app.candidate_name, role: app.vacancy_title, company: company.name, reference: app.reference }),
            relatedType: 'hr_application',
            relatedId: app.id,
          });
          messages++;
        }
        rejected.push(app.id);
      }
      await audit(db, SYSTEM_ACTOR, { action: 'hr.candidates.rejected', entityType: 'approval', entityId: approval.id, summary: `${rejected.length} application(s) rejected under approval ${approval.id}; ${messages} message(s) queued`, data: { applicationIds: rejected } });
      return { rejected, messagesQueued: messages };
    },
    async verify({ db, approval, payload, result }) {
      const done = await db.one<{ n: number }>("SELECT count(*)::int AS n FROM hr_applications WHERE id = ANY($1::uuid[]) AND stage = 'rejected' AND decision_approval_id = $2", [payload.rejections.map((r) => r.applicationId), approval.id]);
      if (done.n !== payload.rejections.length) return { verified: false, details: `Expected ${payload.rejections.length} rejected application(s) but found ${done.n}.` };
      return verifyOutboundMessages(db, approval.id, Number(result.messagesQueued ?? 0));
    },
  } satisfies ActionHandler<z.infer<typeof rejectPayload>>,
];
