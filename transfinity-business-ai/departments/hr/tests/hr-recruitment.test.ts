import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addUser, closeApp, createCompany, drainJobs, getApp, Client } from '../../../tests/helpers/app';

afterAll(closeApp);

const outbox = (c: Client) => c.db((db) => db.query<any>('SELECT * FROM outbound_messages ORDER BY created_at'));
const approve = (c: Client, id: string, note?: string) => c.ok('POST', `/approvals/${id}/decision`, { decision: 'approve', note });

/** Ten applicants for one Sales Executive vacancy. Skills are deliberately spread between the form and the resume text. */
const CANDIDATES = [
  { name: 'Anitha Raman', exp: 5, skills: 'Sales, Customer service, Tamil, Excel', resume: 'Five years of retail sales. Handled billing in Tally and daily reports in Excel.' },
  { name: 'Bala Murugan', exp: 4, skills: 'Sales, Customer service, Tamil', resume: 'Showroom sales executive. Fluent Tamil and English.' },
  { name: 'Chitra Devi', exp: 3, skills: 'Sales, Tamil', resume: 'Textile counter sales. Known for customer service and repeat buyers. Uses Excel.' },
  { name: 'Dinesh Kumar', exp: 2, skills: 'Sales, Customer service', resume: 'Field sales for FMCG distributor. Speaks Tamil and Telugu.' },
  { name: 'Elango Perumal', exp: 6, skills: 'Customer service, Tamil, Tally', resume: 'Front office and accounts assistant.' },
  { name: 'Fathima Begum', exp: 1, skills: 'Sales, Customer service, Tamil, Excel, Tally', resume: 'One year as a sales trainee.' },
  { name: 'Ganesh Babu', exp: 2, skills: 'Tamil', resume: 'Delivery partner. Looking to move into a shop role.' },
  { name: 'Hema Latha', exp: 0, skills: 'Customer service', resume: 'Fresher. Completed B.Com. Good with Excel.' },
  { name: 'Imran Khan', exp: 3, skills: 'Sales, Customer service, Tamil', resume: 'Mobile showroom sales. Top seller for two quarters.' },
  { name: 'Jaya Lakshmi', exp: 0, skills: 'Typing', resume: 'Data entry operator.' },
];

describe('Ten-candidate hiring workflow (acceptance: HR assessment, approval before hiring communications)', () => {
  let founder: Client;
  let manager: Client;
  let visitor: Client;
  let slug: string;
  let vacancyId: string;
  let assessmentId: string;
  const apps: Record<string, { id: string; reference: string; email: string }> = {};
  const emailOf = (name: string) => `${name.toLowerCase().replace(/\s+/g, '.')}@candidates.example`;
  const list = () => founder.ok('GET', `/hr/applications?vacancyId=${vacancyId}`);
  const stageOf = async (name: string) => (await founder.ok('GET', `/hr/applications/${apps[name].id}`)).stage;

  beforeAll(async () => {
    founder = await createCompany('Kovai Silks');
    manager = await addUser(founder, 'manager', 'Meena HR');
    visitor = new Client(await getApp());
    slug = founder.company.slug;
  });

  it('drafts a vacancy, offers a JD draft and blocks discriminatory wording before publishing', async () => {
    const v = await manager.ok('POST', '/hr/vacancies', {
      title: 'Sales Executive',
      department: 'Sales',
      location: 'Coimbatore',
      employmentType: 'full_time',
      openings: 1,
      salaryMin: 18000,
      salaryMax: 25000,
      mustHave: ['Sales', 'Customer service', 'Tamil'],
      niceToHave: 'Excel, Tally',
      minExperienceYears: 2,
      education: "Bachelor's degree preferred",
      weights: { skills: 40, experience: 20, assessment: 20, interview: 20 },
    });
    vacancyId = v.id;
    expect(v.status).toBe('draft');
    expect(v.nice_to_have).toEqual(['Excel', 'Tally']);
    expect(v.fairness_ok).toBe(true); // "Bachelor's degree" is education, not marital status

    // No description yet → cannot be published.
    expect((await manager.post(`/hr/vacancies/${vacancyId}/publish`)).status).toBe(400);

    const draft = await manager.ok('POST', `/hr/vacancies/${vacancyId}/draft-description`, { apply: true });
    expect(draft.isDraft).toBe(true);
    expect(draft.draft).toContain('Sales Executive');
    expect(draft.draft).toContain('Customer service');

    // Discriminatory wording is flagged and blocks the publish request.
    await manager.ok('PATCH', `/hr/vacancies/${vacancyId}`, { description: `${draft.draft}\nOnly male candidates below 30 years of age. Unmarried preferred.` });
    const fairness = await manager.ok('GET', `/hr/vacancies/${vacancyId}/fairness`);
    expect(fairness.ok).toBe(false);
    expect(fairness.flags.map((f: any) => f.category)).toEqual(expect.arrayContaining(['gender', 'age', 'marital_status']));
    const blocked = await manager.post(`/hr/vacancies/${vacancyId}/publish`);
    expect(blocked.status).toBe(400);
    expect(blocked.body.error).toBe('fairness_check_failed');
    expect((await founder.ok('GET', '/approvals?status=pending')).length).toBe(0);

    await manager.ok('PATCH', `/hr/vacancies/${vacancyId}`, { description: `${draft.draft}\nYou will serve walk-in customers at our Coimbatore showroom.` });
    expect((await manager.ok('GET', `/hr/vacancies/${vacancyId}/fairness`)).ok).toBe(true);
  });

  it('a publish request by a manager stays pending and invisible; the Founder approves it', async () => {
    const req = await manager.ok('POST', `/hr/vacancies/${vacancyId}/publish`);
    expect(req.executed).toBe(false);
    expect(req.approval.status).toBe('pending');
    expect(req.approval.actionType).toBe('hr.publish_vacancy');

    // Nothing is public yet and nobody can apply.
    const before = await visitor.ok('GET', `/hr/public/${slug}/jobs`);
    expect(before.company.name).toBe('Kovai Silks');
    expect(before.jobs).toEqual([]);
    expect((await visitor.get(`/hr/public/${slug}/jobs/${vacancyId}`)).status).toBe(404);
    expect((await visitor.upload(`/hr/public/${slug}/jobs/${vacancyId}/apply`, { filename: 'cv.txt', contentType: 'text/plain', data: 'x' }, { name: 'Early Bird', email: 'early@candidates.example', consent: 'true' })).status).toBe(404);
    // The manager cannot approve their own request, and the database refuses a direct publish.
    expect((await manager.post(`/approvals/${req.approval.id}/decision`, { decision: 'approve' })).status).toBe(403);
    await expect(founder.db((db) => db.exec('UPDATE hr_vacancies SET status = $2, published = true WHERE id = $1', [vacancyId, 'open']))).rejects.toThrow(/founder approval required/);

    const decided = await approve(founder, req.approval.id, 'Go ahead');
    expect(decided.status).toBe('executed');
    expect(decided.verified).toBe(true);

    const jobs = await visitor.ok('GET', `/hr/public/${slug}/jobs`);
    expect(jobs.jobs.length).toBe(1);
    const job = jobs.jobs[0];
    expect(Object.keys(job).sort()).toEqual(['department', 'description', 'employmentType', 'id', 'location', 'postedAt', 'requirements', 'salaryRange', 'title'].sort());
    expect(job.requirements).toEqual({ mustHave: ['Sales', 'Customer service', 'Tamil'], niceToHave: ['Excel', 'Tally'], minExperienceYears: 2, education: "Bachelor's degree preferred" });
    expect(job.salaryRange).toContain('18,000');
    expect((await visitor.ok('GET', `/hr/public/${slug}/jobs/${vacancyId}`)).title).toBe('Sales Executive');

    // Public wording of a live vacancy cannot be changed without a new approval.
    expect((await manager.patch(`/hr/vacancies/${vacancyId}`, { description: 'Changed after approval' })).status).toBe(409);
  });

  it('ten candidates apply through the public page with resumes; duplicates and missing consent are refused politely', async () => {
    for (const c of CANDIDATES) {
      const res = await visitor.upload(
        `/hr/public/${slug}/jobs/${vacancyId}/apply`,
        { filename: `${c.name.split(' ')[0].toLowerCase()}-resume.txt`, contentType: 'text/plain', data: c.resume },
        { name: c.name, email: emailOf(c.name), phone: '+91 98765 43210', experienceYears: String(c.exp), skills: c.skills, coverLetter: 'I would like to join your showroom team.', consent: 'true' },
      );
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['applicationId', 'message', 'reference']);
      expect(res.body.reference).toMatch(/^APP-[A-Z0-9]{8}$/);
      apps[c.name] = { id: res.body.applicationId, reference: res.body.reference, email: emailOf(c.name) };
    }
    const dup = await visitor.upload(`/hr/public/${slug}/jobs/${vacancyId}/apply`, { filename: 'again.txt', contentType: 'text/plain', data: 'again' }, { name: 'Anitha Raman', email: emailOf('Anitha Raman').toUpperCase(), skills: 'Sales', consent: 'true' });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toMatch(/already have an application/i);
    expect(dup.body.message).not.toContain('APP-');
    const noConsent = await visitor.upload(`/hr/public/${slug}/jobs/${vacancyId}/apply`, { filename: 'x.txt', contentType: 'text/plain', data: 'x' }, { name: 'No Consent', email: 'noconsent@candidates.example', skills: 'Sales', consent: 'false' });
    expect(noConsent.status).toBe(400);
    expect(noConsent.body.message).toMatch(/consent/i);
    expect((await visitor.upload(`/hr/public/${slug}/jobs/${vacancyId}/apply`, { filename: 'virus.exe', contentType: 'application/octet-stream', data: 'MZ' }, { name: 'Bad File', email: 'bad@candidates.example', consent: 'true' })).status).toBe(400);

    const rows = await list();
    expect(rows.length).toBe(10);
    expect(rows.every((r: any) => r.stage === 'applied' && r.has_resume)).toBe(true);

    // Resumes are stored encrypted, owned by the application, and never indexed into AI memory.
    const docs = await founder.db((db) => db.query<any>("SELECT encrypted, owner_type, owner_id, category FROM documents WHERE owner_type = 'hr_application'"));
    expect(docs.length).toBe(10);
    expect(docs.every((d) => d.encrypted && d.category === 'resume')).toBe(true);
    expect((await founder.ok('GET', '/memory?q=Tally billing retail sales')).filter((m: any) => m.kind === 'document').length).toBe(0);
    const dl = await manager.get(`/hr/applications/${apps['Anitha Raman'].id}/resume`);
    expect(String(dl.body)).toContain('Five years of retail sales');
  });

  it('screening ranks everyone with a readable breakdown, ignores protected attributes and rejects no one', async () => {
    const rows = await list();
    const byName = Object.fromEntries(rows.map((r: any) => [r.candidate_name, r]));
    // Ranked by score; the strongest profile first, the weakest last.
    expect(rows[0].candidate_name).toBe('Anitha Raman');
    expect(rows[rows.length - 1].candidate_name).toBe('Jaya Lakshmi');
    expect(byName['Anitha Raman'].score).toBe(100);
    expect(byName['Jaya Lakshmi'].score).toBe(0);
    expect(rows.every((r: any) => r.provisional)).toBe(true); // no assessment / interview yet

    const chitra = await founder.ok('GET', `/hr/applications/${apps['Chitra Devi'].id}`);
    const skills = chitra.score_breakdown.components.find((c: any) => c.key === 'skills');
    // "Customer service" and "Excel" were only in the resume text.
    expect(skills.mustHave).toEqual([
      { skill: 'Sales', matched: true, source: 'application' },
      { skill: 'Customer service', matched: true, source: 'resume' },
      { skill: 'Tamil', matched: true, source: 'application' },
    ]);
    expect(skills.niceToHave.find((s: any) => s.skill === 'Excel')).toEqual({ skill: 'Excel', matched: true, source: 'resume' });
    expect(skills.explanation).toContain('3 of 3 must-have');
    expect(chitra.score_breakdown.ignoredAttributes).toEqual(expect.arrayContaining(['name', 'gender', 'age', 'religion', 'caste', 'marital status', 'photo', 'address']));
    expect(chitra.score_breakdown.note).toMatch(/No one is rejected by a score/);
    const fathima = await founder.ok('GET', `/hr/applications/${apps['Fathima Begum'].id}`);
    expect(fathima.weaknesses.join(' ')).toContain('Below the experience requirement (1 of 2 years)');
    expect(fathima.timeline[0].event).toBe('applied');

    // Same job-related facts as Imran, with age / gender / religion / marital status in the resume: identical score.
    const twin = await manager.upload(
      '/hr/applications',
      { filename: 'twin.txt', contentType: 'text/plain', data: 'Mobile showroom sales. Top seller for two quarters. Age: 54. Female. Married. Religion: Hindu. Address: 12 Temple Street.' },
      { vacancyId, name: 'Zeenat Twin', email: 'zeenat.twin@candidates.example', experienceYears: '3', skills: 'Sales, Customer service, Tamil', consent: 'true', source: 'referral' },
    );
    expect(twin.status).toBe(200);
    expect(twin.body.score).toBe(byName['Imran Khan'].score);
    await manager.ok('POST', `/hr/applications/${twin.body.id}/stage`, { stage: 'withdrawn', reason: 'Test profile removed from the pipeline' });

    // Re-screening changes scores only: every low scorer is still in the pipeline.
    expect((await manager.ok('POST', `/hr/vacancies/${vacancyId}/screen`)).rescored).toBe(10);
    expect((await list()).filter((r: any) => r.stage === 'applied').length).toBe(10);
    expect(await stageOf('Jaya Lakshmi')).toBe('applied');
    // Not even with direct SQL can someone be rejected, offered or hired without the Founder's approval.
    for (const stage of ['rejected', 'offered', 'hired']) {
      await expect(founder.db((db) => db.exec('UPDATE hr_applications SET stage = $2 WHERE id = $1', [apps['Jaya Lakshmi'].id, stage]))).rejects.toThrow(/founder approval required/);
    }
    expect((await manager.post(`/hr/applications/${apps['Jaya Lakshmi'].id}/stage`, { stage: 'rejected' })).status).toBe(400);
  });

  it('records role-specific assessments and structured interviews, and the scores follow the configured weights', async () => {
    const assessment = await manager.ok('POST', '/hr/assessments', {
      vacancyId,
      title: 'Sales role test',
      questions: 'A customer says the saree is too costly. What do you say? | 10\nCalculate 12% discount on 2,450 | 5\nList three ways to greet a walk-in customer | 5',
    });
    assessmentId = assessment.id;
    expect(assessment.max_score).toBe(20);
    expect(assessment.questions.map((q: any) => q.id)).toEqual(['q1', 'q2', 'q3']);
    // Every candidate of the vacancy is assigned the test.
    const assigned = await manager.ok('GET', `/hr/assessments/${assessmentId}`);
    expect(assigned.candidates.length).toBe(10);
    expect(assigned.candidates.every((c: any) => c.result_status === 'pending')).toBe(true);

    const marks: Record<string, number> = { 'Anitha Raman': 16, 'Bala Murugan': 18, 'Chitra Devi': 14, 'Dinesh Kumar': 12, 'Elango Perumal': 9, 'Fathima Begum': 15, 'Ganesh Babu': 8, 'Hema Latha': 11, 'Imran Khan': 17, 'Jaya Lakshmi': 6 };
    for (const [name, total] of Object.entries(marks)) {
      await manager.ok('POST', `/hr/applications/${apps[name].id}/stage`, { stage: 'assessment', reason: 'Invited to the role test' });
      if (name === 'Anitha Raman') {
        const r = await manager.ok('POST', `/hr/assessments/${assessmentId}/results`, {
          applicationId: apps[name].id,
          answers: [
            { questionId: 'q1', answer: 'I explain the weave quality and offer a similar piece in her budget.', score: 8 },
            { questionId: 'q2', answer: '294', score: 5 },
            { questionId: 'q3', answer: 'Vanakkam, welcome, how can I help', score: 3 },
          ],
        });
        expect(r.score).toBe(16);
        expect(r.percent).toBe(80);
      } else await manager.ok('POST', `/hr/assessments/${assessmentId}/results`, { applicationId: apps[name].id, score: total });
    }
    expect((await manager.post(`/hr/assessments/${assessmentId}/results`, { applicationId: apps['Bala Murugan'].id, score: 25 })).status).toBe(400);

    // Structured interviews for the five strongest so far.
    const ratings: Record<string, [number, number, number, number]> = { 'Anitha Raman': [5, 4, 5, 4], 'Bala Murugan': [4, 4, 4, 4], 'Imran Khan': [5, 5, 4, 5], 'Chitra Devi': [3, 4, 4, 3], 'Dinesh Kumar': [3, 3, 3, 3] };
    for (const [name, [jobKnowledge, problemSolving, communication, workExamples]] of Object.entries(ratings)) {
      await manager.ok('POST', `/hr/applications/${apps[name].id}/stage`, { stage: 'interview' });
      const iv = await manager.ok('POST', '/hr/interviews', { applicationId: apps[name].id, interviewerName: 'Meena HR', mode: 'in_person', scheduledAt: '2026-12-21T05:30:00.000Z', location: 'Head office, Coimbatore' });
      const done = await manager.ok('POST', `/hr/interviews/${iv.id}/scorecard`, { jobKnowledge, problemSolving, communication, workExamples, recommendation: jobKnowledge >= 4 ? 'yes' : 'maybe', notes: 'Structured interview with the same four criteria for every candidate.' });
      expect(done.status).toBe('completed');
      expect(done.scorecard.length).toBe(4);
    }

    const imran = await founder.ok('GET', `/hr/applications/${apps['Imran Khan'].id}`);
    // skills 3/3 must (80) + 0/2 nice = 80; experience 100; assessment 85; interview 4.75/5 = 95 → 0.4*80 + 0.2*100 + 0.2*85 + 0.2*95 = 88
    expect(imran.score).toBe(88);
    expect(imran.provisional).toBe(false);
    expect(imran.interviews[0].overall_rating).toBe(4.75);
    expect(imran.timeline.map((e: any) => e.event)).toEqual(expect.arrayContaining(['applied', 'stage_changed', 'assessment_recorded', 'interview_scheduled', 'interview_completed']));
    expect(imran.timeline.find((e: any) => e.event === 'stage_changed').actor_name).toBe('Meena HR');

    // Changing the weights changes the ranking transparently.
    await manager.ok('PATCH', `/hr/vacancies/${vacancyId}`, { weights: { skills: 10, experience: 10, assessment: 40, interview: 40 } });
    await manager.ok('POST', `/hr/vacancies/${vacancyId}/screen`);
    expect((await founder.ok('GET', `/hr/applications/${apps['Imran Khan'].id}`)).score).toBe(90); // 8 + 10 + 34 + 38
    await manager.ok('PATCH', `/hr/vacancies/${vacancyId}`, { weights: { skills: 40, experience: 20, assessment: 20, interview: 20 } });
    await manager.ok('POST', `/hr/vacancies/${vacancyId}/screen`);
  });

  it('an interview invitation is an external message: pending for a manager, nothing sent', async () => {
    const iv = await manager.ok('POST', '/hr/interviews', { applicationId: apps['Fathima Begum'].id, interviewerName: 'Meena HR', mode: 'video', scheduledAt: '2026-12-22T09:00:00.000Z' });
    const req = await manager.ok('POST', `/hr/interviews/${iv.id}/invite`, {});
    expect(req.executed).toBe(false);
    expect(req.approval.actionType).toBe('hr.send_interview_invite');
    expect(req.approval.summary).toContain('Fathima Begum');
    expect((await outbox(founder)).length).toBe(0);
    expect((await manager.ok('GET', `/hr/interviews?applicationId=${apps['Fathima Begum'].id}`))[0].invite_status).toBe('awaiting_approval');
    // The Founder says No: nothing is sent, the interview record is untouched.
    const rejected = await founder.ok('POST', `/approvals/${req.approval.id}/decision`, { decision: 'reject', note: 'Hold interviews until January' });
    expect(rejected.status).toBe('rejected');
    await drainJobs();
    expect((await outbox(founder)).length).toBe(0);
    expect((await manager.ok('GET', `/hr/interviews?applicationId=${apps['Fathima Begum'].id}`))[0].invite_status).toBe('not_sent');
  });

  it('the shortlist recommendation carries evidence, asks Finance, and creates pending approvals — nothing is sent', async () => {
    const shortlist = await manager.ok('GET', `/hr/vacancies/${vacancyId}/shortlist`);
    expect(shortlist.ranked.length).toBe(10);
    expect(shortlist.ranked.slice(0, 3).map((r: any) => r.candidateName)).toEqual(['Anitha Raman', 'Imran Khan', 'Bala Murugan']);
    expect(shortlist.ranked[0].components.length).toBe(4);
    expect(shortlist.ranked[0].strengths.length).toBeGreaterThan(0);
    // Candidates grouped by the vacancy skills they showed.
    expect(shortlist.skillGroups.find((g: any) => g.skill === 'Tally').candidates).toEqual(expect.arrayContaining(['Anitha Raman', 'Elango Perumal', 'Fathima Begum']));
    expect(shortlist.skillGroups.find((g: any) => g.skill === 'Sales').candidates).not.toContain('Jaya Lakshmi');

    // A person shortlists two; the recommendation follows that human choice and the single opening.
    await manager.ok('POST', `/hr/applications/${apps['Anitha Raman'].id}/stage`, { stage: 'shortlisted', reason: 'Best overall' });
    await manager.ok('POST', `/hr/applications/${apps['Imran Khan'].id}/stage`, { stage: 'shortlisted', reason: 'Strong interview' });
    await manager.ok('POST', `/hr/applications/${apps['Anitha Raman'].id}/review`, { note: 'Checked resume and references by phone.' });

    const rec = await manager.ok('POST', `/hr/vacancies/${vacancyId}/recommend`, { top: 2, startDate: '2027-01-04' });
    expect(rec.report.recommendedNames).toEqual(['Anitha Raman', 'Imran Khan']);
    expect(rec.report.basis).toMatch(/shortlisted/);
    expect(rec.approvals.length).toBe(2);
    expect(rec.approvals.every((a: any) => a.status === 'pending' && a.actionType === 'hr.send_offer')).toBe(true);
    expect(rec.approvals[0].summary).toContain('Skills (weight 40%)');
    expect(rec.approvals[0].summary).toContain('rejects no one');
    expect(rec.approvals[0].costEstimate).toBe(18000 * 12);
    expect(rec.approvals[0].evidence.length).toBeGreaterThan(0);
    // Finance is not installed in this isolated run: handled as a data gap, never as an invented answer.
    expect(rec.budget.checked).toBe(false);
    expect(rec.dataGaps.join(' ')).toMatch(/could not be checked with Finance/);
    expect(rec.approvals[0].risks.join(' ')).toMatch(/not verified by Finance/);
    const bus = await founder.ok('GET', '/ceo/orchestration');
    expect(bus.find((r: any) => r.from_department === 'hr' && r.to_department === 'finance' && r.type === 'budget_check').status).toBe('unsupported');
    expect((await manager.ok('GET', `/hr/recommendations/${rec.recommendationId}`)).ranked.length).toBe(10);

    // Even the Founder asking for the recommendation only gets pending requests (already-waiting ones are not duplicated).
    const again = await founder.ok('POST', `/hr/vacancies/${vacancyId}/recommend`, { top: 2 });
    expect(again.approvals.length).toBe(0);
    expect(again.report.skipped.length).toBe(2);

    // Nothing has left the building.
    await drainJobs();
    expect((await outbox(founder)).length).toBe(0);
    expect(await stageOf('Anitha Raman')).toBe('shortlisted');
    expect((await founder.db((db) => db.query('SELECT 1 FROM hr_offers'))).length).toBe(0);
    await expect(founder.db((db) => db.exec("INSERT INTO hr_offers (company_id, approval_id, application_id, salary, channel, message) VALUES ($1, $2, $3, 1, 'email', 'x')", [founder.company.id, rec.approvals[0].id, apps['Anitha Raman'].id]))).rejects.toThrow(/founder approval required/);
  });

  it('the Founder approves one offer: only that candidate is affected, the message is queued and delivered by the worker', async () => {
    const pending = (await founder.ok('GET', '/approvals?status=pending')).filter((a: any) => a.actionType === 'hr.send_offer');
    expect(pending.length).toBe(2);
    const forAnitha = pending.find((a: any) => a.payload.applicationId === apps['Anitha Raman'].id);
    const forImran = pending.find((a: any) => a.payload.applicationId === apps['Imran Khan'].id);

    const done = await approve(founder, forAnitha.id, 'Offer at the bottom of the range');
    expect(done.status).toBe('executed');
    expect(done.verified).toBe(true);

    const messages = await outbox(founder);
    expect(messages.length).toBe(1);
    expect(messages[0].to_address).toBe(emailOf('Anitha Raman'));
    expect(messages[0].approval_id).toBe(forAnitha.id);
    expect(messages[0].status).toBe('queued');
    expect(messages[0].body).toContain('Sales Executive');
    expect(messages[0].body).toContain('18,000');
    expect(await drainJobs()).toBeGreaterThan(0);
    const delivered = await outbox(founder);
    expect(delivered[0].status).toBe('simulated'); // no SMTP configured in tests: local outbox, honestly labelled
    expect(delivered[0].provider).toBe('local_outbox');

    expect(await stageOf('Anitha Raman')).toBe('offered');
    expect(await stageOf('Imran Khan')).toBe('shortlisted'); // approval for one candidate does not touch another
    const anitha = await founder.ok('GET', `/hr/applications/${apps['Anitha Raman'].id}`);
    const offerEvent = anitha.timeline.find((e: any) => e.event === 'offer_sent');
    expect(offerEvent.actor_name).toBe('Test Founder (Founder)');
    expect(offerEvent.approval_id).toBe(forAnitha.id);
    expect(offerEvent.reason).toBe('Offer at the bottom of the range');

    // The Founder says No to the second offer: nothing happens to Imran.
    await founder.ok('POST', `/approvals/${forImran.id}/decision`, { decision: 'reject', note: 'Only one opening' });
    await drainJobs();
    expect((await outbox(founder)).length).toBe(1);
    expect(await stageOf('Imran Khan')).toBe('shortlisted');
  });

  it('hiring needs its own approval and creates the employee with an onboarding checklist', async () => {
    await manager.ok('POST', `/hr/applications/${apps['Anitha Raman'].id}/offer-response`, { response: 'accepted', note: 'Accepted by phone' });
    const req = await manager.ok('POST', `/hr/applications/${apps['Anitha Raman'].id}/hire`, { joinDate: '2027-01-04' });
    expect(req.executed).toBe(false);
    expect((await founder.ok('GET', '/hr/employees')).length).toBe(0);
    expect(await stageOf('Anitha Raman')).toBe('offered');

    const done = await approve(founder, req.approval.id);
    expect(done.status).toBe('executed');
    expect(done.verified).toBe(true);
    const employees = await founder.ok('GET', '/hr/employees');
    expect(employees.length).toBe(1);
    expect(employees[0]).toMatchObject({ name: 'Anitha Raman', code: 'EMP-0001', designation: 'Sales Executive', department: 'Sales', join_date: '2027-01-04', salary: 18000, status: 'active' });
    const detail = await founder.ok('GET', `/hr/employees/${employees[0].id}`);
    expect(detail.onboarding.length).toBeGreaterThanOrEqual(5);
    expect(detail.onboarding.every((i: any) => i.done === false)).toBe(true);
    expect(await stageOf('Anitha Raman')).toBe('hired');
    const v = await founder.ok('GET', `/hr/vacancies/${vacancyId}`);
    expect(v.filled).toBe(1);
    // Filling the opening rejected nobody.
    expect((await list()).filter((r: any) => r.stage === 'rejected').length).toBe(0);
  });

  it('others are rejected only through an approved hr.reject_candidates with reasons; a Founder "No" changes nothing', async () => {
    const targets = ['Ganesh Babu', 'Hema Latha', 'Jaya Lakshmi'];
    const noReason = await manager.post('/hr/applications/reject', { rejections: [{ applicationId: apps['Jaya Lakshmi'].id, reason: '' }] });
    expect(noReason.status).toBe(400);

    const first = await manager.ok('POST', '/hr/applications/reject', { rejections: targets.map((n) => ({ applicationId: apps[n].id, reason: 'Does not yet have the sales experience this role needs' })) });
    expect(first.executed).toBe(false);
    expect(first.approval.summary).toContain('A score alone is not a reason');
    await founder.ok('POST', `/approvals/${first.approval.id}/decision`, { decision: 'reject', note: 'Keep Hema for the trainee role' });
    for (const n of targets) expect(await stageOf(n)).toBe('assessment');
    expect((await outbox(founder)).length).toBe(1);

    const second = await manager.ok('POST', '/hr/applications/reject', {
      rejections: [
        { applicationId: apps['Ganesh Babu'].id, reason: 'No sales or customer-service experience shown in the application or test' },
        { applicationId: apps['Jaya Lakshmi'].id, reason: 'Profile is data entry; none of the must-have skills shown' },
      ],
    });
    expect(second.approval.status).toBe('pending');
    for (const n of targets) expect(await stageOf(n)).toBe('assessment'); // still nothing until the Founder decides
    const done = await approve(founder, second.approval.id);
    expect(done.status).toBe('executed');
    expect(done.verified).toBe(true);

    expect(await stageOf('Ganesh Babu')).toBe('rejected');
    expect(await stageOf('Jaya Lakshmi')).toBe('rejected');
    expect(await stageOf('Hema Latha')).toBe('assessment'); // not in the approved list → untouched
    expect(await stageOf('Imran Khan')).toBe('shortlisted');
    await drainJobs();
    const messages = await outbox(founder);
    expect(messages.length).toBe(3);
    const toJaya = messages.find((m: any) => m.to_address === emailOf('Jaya Lakshmi'));
    expect(toJaya.body).toContain(apps['Jaya Lakshmi'].reference);
    expect(toJaya.body).not.toContain('data entry'); // the internal reason is not sent
    expect(toJaya.status).toBe('simulated');
    const jaya = await founder.ok('GET', `/hr/applications/${apps['Jaya Lakshmi'].id}`);
    expect(jaya.rejection_reason).toMatch(/data entry/);
    expect(jaya.timeline.find((e: any) => e.event === 'rejected')).toMatchObject({ from_stage: 'assessment', to_stage: 'rejected', actor_name: 'Test Founder (Founder)', approval_id: second.approval.id });
    // A rejected application cannot be moved by hand.
    expect((await manager.post(`/hr/applications/${apps['Jaya Lakshmi'].id}/stage`, { stage: 'screening' })).status).toBe(409);
  });

  it('a rejected candidate appeals; a person corrects the data, re-evaluates and reopens the application', async () => {
    const wrongEmail = await visitor.post(`/hr/public/${slug}/applications/${apps['Jaya Lakshmi'].reference}/appeal`, { email: 'someone.else@candidates.example', message: 'Please look at my application again.' });
    expect(wrongEmail.status).toBe(404);
    const res = await visitor.post(`/hr/public/${slug}/applications/${apps['Jaya Lakshmi'].reference}/appeal`, { email: emailOf('Jaya Lakshmi'), message: 'I worked two years in my family textile shop doing sales and customer service in Tamil, but did not write it in the form.' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    const appeals = await manager.ok('GET', '/hr/appeals?status=open');
    expect(appeals.length).toBe(1);
    expect(appeals[0]).toMatchObject({ candidate_name: 'Jaya Lakshmi', application_stage: 'rejected' });
    const founderNotes = await founder.ok('GET', '/notifications');
    expect(founderNotes.items.some((n: any) => n.kind === 'hr.appeal.received')).toBe(true);
    expect((await manager.ok('GET', '/notifications')).items.some((n: any) => n.kind === 'hr.appeal.received')).toBe(true);

    const reviewed = await manager.ok('POST', `/hr/appeals/${appeals[0].id}/review`, {
      outcome: 'upheld',
      note: 'Verified the shop experience by phone with the owner.',
      experienceYears: 2,
      skills: 'Sales, Customer service, Tamil, Typing',
      replyMessage: 'Dear Jaya, we have looked at your application again and would like to continue with it.',
    });
    expect(reviewed.application).toMatchObject({ stage: 'screening', reEvaluated: true, reopened: true, scoreBefore: 6 });
    expect(reviewed.application.scoreAfter).toBeGreaterThan(50);
    // The reply to the candidate is an external message → waits for the Founder.
    expect(reviewed.reply.executed).toBe(false);
    expect(reviewed.reply.approval.actionType).toBe('ceo.send_external_message');
    expect((await outbox(founder)).length).toBe(3);

    const jaya = await founder.ok('GET', `/hr/applications/${apps['Jaya Lakshmi'].id}`);
    expect(jaya.stage).toBe('screening');
    expect(jaya.appeals[0].status).toBe('upheld');
    expect(jaya.timeline.map((e: any) => e.event)).toEqual(expect.arrayContaining(['rejected', 'appeal_received', 'data_corrected', 'reopened']));
    expect((await manager.post(`/hr/appeals/${appeals[0].id}/review`, { outcome: 'dismissed', note: 'second attempt' })).status).toBe(409);

    // Full audit trail of the hiring decisions.
    const audit = await founder.ok('GET', '/audit?limit=500');
    expect(audit.map((a: any) => a.action)).toEqual(expect.arrayContaining(['hr.vacancy.created', 'hr.vacancy.published', 'hr.application.received', 'hr.offer.sent', 'hr.employee.created', 'hr.candidates.rejected', 'hr.appeal.received', 'hr.appeal.upheld']));
    expect(await founder.ok('GET', '/audit/verify')).toEqual({ intact: true, brokenAt: null });
  });

  it('removes a candidate\'s personal data on request (admins only)', async () => {
    const hema = await founder.ok('GET', `/hr/applications/${apps['Hema Latha'].id}`);
    expect((await manager.del(`/hr/candidates/${hema.candidate_id}`)).status).toBe(403);
    const out = await founder.ok('DELETE', `/hr/candidates/${hema.candidate_id}`);
    expect(out.anonymised).toBe(true);
    const after = await founder.ok('GET', `/hr/applications/${apps['Hema Latha'].id}`);
    expect(after).toMatchObject({ candidate_name: 'Removed candidate', candidate_email: null, candidate_phone: null, stage: 'withdrawn', has_resume: false, cover_letter: null, skills: [] });
    expect((await founder.db((db) => db.query("SELECT 1 FROM documents WHERE owner_type = 'hr_application' AND owner_id = $1", [apps['Hema Latha'].id]))).length).toBe(0);
    expect(after.timeline.some((e: any) => e.event === 'data_removed')).toBe(true);
  });

  it('keeps companies apart: a second company sees nothing, internally or on its public page', async () => {
    const other = await createCompany('Rival Textiles');
    expect(await other.ok('GET', '/hr/vacancies')).toEqual([]);
    expect(await other.ok('GET', '/hr/applications')).toEqual([]);
    expect(await other.ok('GET', '/hr/employees')).toEqual([]);
    expect(await other.ok('GET', '/hr/appeals')).toEqual([]);
    expect((await other.get(`/hr/vacancies/${vacancyId}`)).status).toBe(404);
    expect((await other.get(`/hr/applications/${apps['Imran Khan'].id}`)).status).toBe(404);
    expect((await other.get(`/hr/applications/${apps['Imran Khan'].id}/resume`)).status).toBe(404);
    expect((await other.post(`/hr/applications/${apps['Imran Khan'].id}/offer`, { salary: 1 })).status).toBe(404);
    expect((await other.post(`/hr/applications/${apps['Imran Khan'].id}/stage`, { stage: 'withdrawn' })).status).toBe(404);
    expect((await other.post('/hr/applications/reject', { rejections: [{ applicationId: apps['Imran Khan'].id, reason: 'cross-tenant attempt' }] })).status).toBe(404);

    // Company B's careers page never lists company A's job, and A's job cannot be reached or applied to through B's slug.
    const jobsB = await visitor.ok('GET', `/hr/public/${other.company.slug}/jobs`);
    expect(jobsB).toEqual({ company: { name: 'Rival Textiles' }, jobs: [] });
    expect((await visitor.get(`/hr/public/${other.company.slug}/jobs/${vacancyId}`)).status).toBe(404);
    expect((await visitor.upload(`/hr/public/${other.company.slug}/jobs/${vacancyId}/apply`, { filename: 'cv.txt', contentType: 'text/plain', data: 'x' }, { name: 'Cross Tenant', email: 'cross@candidates.example', consent: 'true' })).status).toBe(404);
    expect((await visitor.post(`/hr/public/${other.company.slug}/applications/${apps['Imran Khan'].reference}/appeal`, { email: emailOf('Imran Khan'), message: 'Trying through the wrong company page.' })).status).toBe(404);
    expect((await visitor.get('/hr/public/no-such-company/jobs')).status).toBe(404);

    // Switching the careers page off hides everything at once.
    await founder.ok('PUT', '/hr/careers', { enabled: false });
    expect((await visitor.get(`/hr/public/${slug}/jobs`)).status).toBe(404);
    expect((await manager.put?.call(manager, '/hr/careers', { enabled: true }))?.status ?? 403).toBe(403);
    await founder.ok('PUT', '/hr/careers', { enabled: true });
    expect((await visitor.ok('GET', `/hr/public/${slug}/jobs`)).jobs.length).toBe(1);
  });
});
