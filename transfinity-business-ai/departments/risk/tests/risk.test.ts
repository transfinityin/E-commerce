import { afterAll, describe, expect, it } from 'vitest';
import { requestDepartment } from '@transfinity/ai-core';
import { addDays } from '@transfinity/shared';
import { addUser, closeApp, createCompany, drainJobs } from '../../../tests/helpers/app';

afterAll(closeApp);

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const highRisk = (title: string, extra: Record<string, unknown> = {}) => ({ title, category: 'operational', likelihood: 4, impact: 5, ...extra });

describe('Risk register', () => {
  it('records, scores, ranks and updates risks; duplicates are refused', async () => {
    const c = await createCompany('Risk Works');
    const fire = await c.ok('POST', '/risk/risks', highRisk('Fire in the warehouse', { description: 'Old wiring', category: 'safety' }));
    expect(fire.score).toBe(20);
    expect(fire.level).toBe('high');
    expect(fire.status).toBe('open');
    expect(fire.has_mitigation).toBe(false);
    const late = await c.ok('POST', '/risk/risks', { title: 'Courier delays', category: 'operational', likelihood: 3, impact: 2, mitigationPlan: 'Second courier on standby', reviewDate: addDays(today(), 30) });
    expect(late.score).toBe(6);
    expect(late.level).toBe('low');

    const dup = await c.post('/risk/risks', highRisk('fire in the WAREHOUSE', { category: 'safety' }));
    expect(dup.status).toBe(409);
    expect((await c.post('/risk/risks', { title: 'Bad', category: 'x', likelihood: 6, impact: 1 })).status).toBe(400);

    const list = await c.ok('GET', '/risk/risks');
    expect(list.map((r: any) => r.title)).toEqual(['Fire in the warehouse', 'Courier delays']);
    expect((await c.ok('GET', '/risk/risks?minScore=15')).length).toBe(1);

    const patched = await c.ok('PATCH', `/risk/risks/${fire.id}`, { mitigationPlan: 'Rewire and install extinguishers', owner: 'Ravi', status: 'mitigating', likelihood: 3 });
    expect(patched.status).toBe('mitigating');
    expect(patched.score).toBe(15);
    expect(patched.has_mitigation).toBe(true);

    // A risk below the high threshold is accepted directly (internal status change, audited).
    const accepted = await c.ok('POST', `/risk/risks/${late.id}/accept`, { rationale: 'Small and already covered' });
    expect(accepted.founderDecisionNeeded).toBe(false);
    expect(accepted.risk.status).toBe('accepted');
    // Re-rated to high later: the earlier acceptance no longer applies.
    const rerated = await c.ok('PATCH', `/risk/risks/${late.id}`, { likelihood: 5, impact: 4 });
    expect(rerated.reopened).toBe(true);
    expect(rerated.status).toBe('open');

    const closed = await c.ok('PATCH', `/risk/risks/${fire.id}`, { status: 'closed' });
    expect(closed.closed_at).toBeTruthy();
    const audit = await c.ok('GET', `/audit?entityType=risk_risk&entityId=${fire.id}`);
    expect(audit.map((a: any) => a.action)).toEqual(expect.arrayContaining(['risk.risk.created', 'risk.risk.updated']));
  });

  it('only the Founder can accept a high risk: pending changes nothing, approval executes, rejection changes nothing', async () => {
    const c = await createCompany();
    const manager = await addUser(c, 'manager');
    const employee = await addUser(c, 'employee');
    expect((await employee.get('/risk/risks')).status).toBe(403);

    const risk = await manager.ok('POST', '/risk/risks', highRisk('Single supplier for fabric'));
    const req = await manager.ok('POST', `/risk/risks/${risk.id}/accept`, { rationale: 'No second supplier exists in the region', reviewDate: addDays(today(), 90) });
    expect(req.executed).toBe(false);
    expect(req.approval.status).toBe('pending');
    expect(req.approval.actionType).toBe('risk.accept_risk');
    expect(req.approval.riskLevel).toBe('high');

    let row = await c.ok('GET', `/risk/risks/${risk.id}`);
    expect(row.status).toBe('open');
    expect(row.acceptance_pending).toBe(true);
    expect(row.acceptances).toEqual([]);
    expect((await manager.post(`/risk/risks/${risk.id}/accept`, { rationale: 'Asking a second time' })).status).toBe(409);
    expect((await manager.post(`/approvals/${req.approval.id}/decision`, { decision: 'approve' })).status).toBe(403);

    const decided = await c.ok('POST', `/approvals/${req.approval.id}/decision`, { decision: 'approve', note: 'Accepted for one quarter' });
    expect(decided.status).toBe('executed');
    expect(decided.verified).toBe(true);
    row = await c.ok('GET', `/risk/risks/${risk.id}`);
    expect(row.status).toBe('accepted');
    expect(row.acceptance_approval_id).toBe(req.approval.id);
    expect(row.review_date).toBe(addDays(today(), 90));
    expect(row.acceptances.length).toBe(1);
    expect(row.acceptances[0].score).toBe(20);

    // Rejection: nothing changes.
    const second = await manager.ok('POST', '/risk/risks', highRisk('Key machine has no spare parts'));
    const req2 = await manager.ok('POST', `/risk/risks/${second.id}/accept`, { rationale: 'Spare parts are too expensive' });
    const rejected = await c.ok('POST', `/approvals/${req2.approval.id}/decision`, { decision: 'reject', note: 'Buy the spare parts instead' });
    expect(rejected.status).toBe('rejected');
    row = await c.ok('GET', `/risk/risks/${second.id}`);
    expect(row.status).toBe('open');
    expect(row.acceptance_pending).toBe(false);
    expect(row.acceptances).toEqual([]);

    // The Founder acting directly is still a recorded approval.
    const direct = await c.ok('POST', `/risk/risks/${second.id}/accept`, { rationale: 'Decided after talking to the vendor' });
    expect(direct.executed).toBe(true);
    expect(direct.approval.origin).toBe('founder_direct');
  });

  it('the database refuses to accept a high risk without an executing approval, and a re-rated risk is not accepted on a stale approval', async () => {
    const c = await createCompany();
    const manager = await addUser(c, 'manager');
    const risk = await c.ok('POST', '/risk/risks', highRisk('Data loss without backups', { category: 'technology' }));
    await expect(c.db((db) => db.exec("UPDATE risk_risks SET status = 'accepted' WHERE id = $1", [risk.id]))).rejects.toThrow(/founder approval required/);
    await expect(c.db((db) => db.insert('risk_risks', { title: 'Sneaky', category: 'other', likelihood: 5, impact: 5, status: 'accepted' }))).rejects.toThrow(/founder approval required/);

    const req = await manager.ok('POST', `/risk/risks/${risk.id}/accept`, { rationale: 'Backups cost too much' });
    await expect(c.db((db) => db.insert('risk_acceptances', { risk_id: risk.id, approval_id: req.approval.id, score: 20, rationale: 'bypass attempt' }))).rejects.toThrow(/founder approval required/);
    await expect(c.db((db) => db.exec("UPDATE risk_risks SET status = 'accepted', acceptance_approval_id = $2 WHERE id = $1", [risk.id, req.approval.id]))).rejects.toThrow(/founder approval required/);

    // The Founder approved a rating of 20; the risk is now 25, so the approval does not cover it.
    await c.ok('PATCH', `/risk/risks/${risk.id}`, { likelihood: 5 });
    const decided = await c.ok('POST', `/approvals/${req.approval.id}/decision`, { decision: 'approve' });
    expect(decided.status).toBe('failed');
    expect(JSON.stringify(decided.executionResult)).toContain('re-rated');
    expect((await c.ok('GET', `/risk/risks/${risk.id}`)).status).toBe('open');
  });

  it('accepts a register_risk request from another department through the orchestration layer (idempotent)', async () => {
    const c = await createCompany();
    const payload = { title: 'Cold room temperature failures', description: 'Three alarms this month', category: 'Operational', likelihood: 3, impact: 5 };
    const first = await c.db((db) => requestDepartment(db, { from: 'operations', to: 'risk', type: 'register_risk', payload, subject: 'Cold room alarms' }));
    expect(first.status).toBe('completed');
    expect(first.response!.duplicate).toBe(false);
    expect(first.evidence.length).toBe(1);
    const again = await c.db((db) => requestDepartment(db, { from: 'finance', to: 'risk', type: 'register_risk', payload: { ...payload, title: 'cold room temperature FAILURES' } }));
    expect(again.response).toEqual({ riskId: first.response!.riskId, duplicate: true });

    const risks = await c.ok('GET', '/risk/risks');
    expect(risks.length).toBe(1);
    expect(risks[0].source_department).toBe('operations');
    expect(risks[0].score).toBe(15);
    expect(risks[0].category).toBe('operational');

    const bad = await c.db((db) => requestDepartment(db, { from: 'operations', to: 'risk', type: 'register_risk', payload: { title: 'x', category: 'a', likelihood: 9, impact: 1 } }));
    expect(bad.status).toBe('failed');
    expect((await c.ok('GET', '/risk/risks')).length).toBe(1);

    // Once the risk is closed the same title can be raised again as a new risk.
    await c.ok('PATCH', `/risk/risks/${first.response!.riskId}`, { status: 'closed' });
    const reraised = await c.db((db) => requestDepartment(db, { from: 'operations', to: 'risk', type: 'register_risk', payload }));
    expect(reraised.response!.duplicate).toBe(false);
    expect(reraised.response!.riskId).not.toBe(first.response!.riskId);
    const bus = await c.ok('GET', '/ceo/orchestration');
    expect(bus.filter((r: any) => r.to_department === 'risk' && r.type === 'register_risk').map((r: any) => r.status).sort()).toEqual(['completed', 'completed', 'completed', 'failed']);
  });
});

describe('Quality', () => {
  it('records inspections, computes the defect rate from them and tracks corrective actions to verification', async () => {
    const c = await createCompany('Quality Mills');
    const employee = await addUser(c, 'employee');
    const viewer = await addUser(c, 'viewer');
    const t = today();
    const a = await employee.ok('POST', '/risk/quality/checks', { subject: 'Cotton shirts', reference: 'BATCH-17', sampleSize: 50, defects: 4, result: 'fail' });
    expect(a.check_date).toBe(t);
    expect(a.inspector).toBe('employee user');
    await employee.ok('POST', '/risk/quality/checks', { subject: 'Cotton shirts', reference: 'BATCH-18', sampleSize: '150', defects: '2', result: 'pass', checkDate: t });
    expect((await employee.post('/risk/quality/checks', { subject: 'Wrong', sampleSize: 5, defects: 6, result: 'fail' })).status).toBe(400);
    expect((await viewer.post('/risk/quality/checks', { subject: 'Nope', sampleSize: 5, defects: 0, result: 'pass' })).status).toBe(403);

    const checks = await employee.ok('GET', '/risk/quality/checks');
    expect(checks.length).toBe(2);
    expect(checks.find((x: any) => x.reference === 'BATCH-17').defect_rate_pct).toBe(8);
    expect((await employee.ok('GET', '/risk/quality/checks?result=fail')).length).toBe(1);
    const monthly = await employee.ok('GET', '/risk/quality/defect-rate');
    expect(monthly).toEqual([{ period: t.slice(0, 7), checks: 2, sample_size: 200, defects: 6, failed: 1, defect_rate_pct: 3 }]);

    // Non-conformance with CAPA: employees can see it, managers maintain it.
    expect((await employee.post('/risk/quality/ncrs', { title: 'Loose stitching' })).status).toBe(403);
    const ncr = await c.ok('POST', '/risk/quality/ncrs', { title: 'Loose stitching on BATCH-17', severity: 'major', checkId: a.id, owner: 'Meena', dueDate: addDays(t, 7) });
    expect(ncr.status).toBe('open');
    expect(ncr.check_reference).toBe('BATCH-17');
    expect(ncr.overdue).toBe(false);
    expect((await c.post(`/risk/quality/ncrs/${ncr.id}/verify`, { effective: true, note: 'Too early' })).status).toBe(409);
    expect((await c.patch(`/risk/quality/ncrs/${ncr.id}`, { status: 'implemented' })).status).toBe(400);
    const impl = await c.ok('PATCH', `/risk/quality/ncrs/${ncr.id}`, { rootCause: 'Worn needle', correctiveAction: 'Needles replaced on line 2', preventiveAction: 'Weekly needle check', status: 'implemented' });
    expect(impl.status).toBe('implemented');
    const notEffective = await c.ok('POST', `/risk/quality/ncrs/${ncr.id}/verify`, { effective: false, note: 'Next batch still had loose stitching' });
    expect(notEffective.status).toBe('in_progress');
    await c.ok('PATCH', `/risk/quality/ncrs/${ncr.id}`, { status: 'implemented' });
    const verified = await c.ok('POST', `/risk/quality/ncrs/${ncr.id}/verify`, { effective: 'true', note: '100 units re-inspected, no defects' });
    expect(verified.status).toBe('verified');
    expect(verified.verified_on).toBe(t);
    expect(verified.verified_by).toBe('Test Founder');
    expect((await employee.ok('GET', '/risk/quality/ncrs?status=verified')).length).toBe(1);

    await c.ok('DELETE', `/risk/quality/checks/${a.id}`);
    expect((await c.ok('GET', `/risk/quality/ncrs/${ncr.id}`)).check_id).toBeNull();
    expect((await employee.ok('GET', '/risk/quality/defect-rate'))[0].defect_rate_pct).toBe(1.33);
  });
});

describe('Business development', () => {
  it('tracks opportunities; partner outreach waits for the Founder and is only queued after approval', async () => {
    const c = await createCompany('Partner Traders');
    const manager = await addUser(c, 'manager');
    const opp = await manager.ok('POST', '/risk/opportunities', { organisation: 'Kovai Boutique Chain', oppType: 'distribution', estimatedValue: '250000', contactName: 'Anitha', contactEmail: 'anitha@kovaiboutique.example', nextStep: 'Send catalogue', nextStepDate: addDays(today(), 3) });
    expect(opp.stage).toBe('identified');
    expect(opp.estimated_value).toBe(250000);
    expect(opp.needs_next_step).toBe(false);
    const bare = await manager.ok('POST', '/risk/opportunities', { organisation: 'Unknown Mills' });
    expect(bare.needs_next_step).toBe(true);
    expect((await manager.post(`/risk/opportunities/${bare.id}/outreach`, { channel: 'email', body: 'Hello there, shall we talk?' })).status).toBe(400);
    expect((await manager.post(`/risk/opportunities/${bare.id}/outreach`, { channel: 'email', to: 'not-an-email', body: 'Hello there, shall we talk?' })).status).toBe(400);

    const req = await manager.ok('POST', `/risk/opportunities/${opp.id}/outreach`, { channel: 'email', subject: 'Distribution partnership', body: 'Dear Anitha, we would like to discuss stocking our range in your stores.' });
    expect(req.executed).toBe(false);
    expect(req.approval.status).toBe('pending');
    expect(req.approval.payload.to).toBe('anitha@kovaiboutique.example');
    expect(await c.db((db) => db.query('SELECT 1 FROM outbound_messages'))).toEqual([]);
    expect(await c.ok('GET', '/risk/outreach')).toEqual([]);
    let detail = await c.ok('GET', `/risk/opportunities/${opp.id}`);
    expect(detail.stage).toBe('identified');
    expect(detail.outreach_pending).toBe(true);
    await expect(c.db((db) => db.insert('risk_outreach', { opportunity_id: opp.id, approval_id: req.approval.id, channel: 'email', to_address: 'x@example.com', body: 'bypass' }))).rejects.toThrow(/founder approval required/);

    const decided = await c.ok('POST', `/approvals/${req.approval.id}/decision`, { decision: 'approve' });
    expect(decided.status).toBe('executed');
    expect(decided.verified).toBe(true);
    detail = await c.ok('GET', `/risk/opportunities/${opp.id}`);
    expect(detail.stage).toBe('contacted');
    expect(detail.outreach.length).toBe(1);
    expect(detail.outreach[0].to_address).toBe('anitha@kovaiboutique.example');
    await drainJobs();
    const sent = await c.ok('GET', '/risk/outreach');
    expect(sent.length).toBe(1);
    expect(sent[0].organisation).toBe('Kovai Boutique Chain');
    expect(sent[0].delivery_status).toBe('simulated'); // no email provider is configured in tests — nothing left the machine

    // Rejected outreach: nothing is sent, the opportunity is untouched.
    const req2 = await manager.ok('POST', `/risk/opportunities/${bare.id}/outreach`, { channel: 'whatsapp', to: '+91 98765 43210', body: 'Hello, we make cotton shirts. Interested?' });
    await c.ok('POST', `/approvals/${req2.approval.id}/decision`, { decision: 'reject', note: 'Do not cold-message on WhatsApp' });
    expect((await c.ok('GET', `/risk/opportunities/${bare.id}`)).outreach).toEqual([]);
    expect((await c.ok('GET', '/risk/outreach')).length).toBe(1);

    const won = await manager.ok('PATCH', `/risk/opportunities/${opp.id}`, { stage: 'won', nextStep: null });
    expect(won.is_open).toBe(false);
    expect((await manager.ok('GET', '/risk/opportunities?open=true')).map((o: any) => o.organisation)).toEqual(['Unknown Mills']);
  });
});

describe('Tenant isolation', () => {
  it('a second company cannot see or touch the first company’s risks, checks, corrective actions or opportunities', async () => {
    const a = await createCompany('Alpha Risk Co');
    const b = await createCompany('Beta Risk Co');
    const risk = await a.ok('POST', '/risk/risks', highRisk('Alpha only risk'));
    const check = await a.ok('POST', '/risk/quality/checks', { subject: 'Alpha goods', sampleSize: 10, defects: 1, result: 'pass' });
    const ncr = await a.ok('POST', '/risk/quality/ncrs', { title: 'Alpha non-conformance' });
    const opp = await a.ok('POST', '/risk/opportunities', { organisation: 'Alpha Partner', contactEmail: 'p@alpha.example' });

    for (const path of ['/risk/risks', '/risk/quality/checks', '/risk/quality/ncrs', '/risk/quality/defect-rate', '/risk/opportunities', '/risk/outreach']) expect(await b.ok('GET', path)).toEqual([]);
    expect((await b.get(`/risk/risks/${risk.id}`)).status).toBe(404);
    expect((await b.patch(`/risk/risks/${risk.id}`, { status: 'closed' })).status).toBe(404);
    expect((await b.post(`/risk/risks/${risk.id}/accept`, { rationale: 'Not mine to accept' })).status).toBe(404);
    expect((await b.del(`/risk/quality/checks/${check.id}`)).status).toBe(404);
    expect((await b.patch(`/risk/quality/ncrs/${ncr.id}`, { status: 'closed' })).status).toBe(404);
    expect((await b.post('/risk/quality/ncrs', { title: 'Linking to a foreign check', checkId: check.id })).status).toBe(404);
    expect((await b.get(`/risk/opportunities/${opp.id}`)).status).toBe(404);
    expect((await b.post(`/risk/opportunities/${opp.id}/outreach`, { channel: 'email', body: 'Trying to message their partner' })).status).toBe(404);
    expect((await b.ok('GET', '/risk/summary')).liveRisks).toBe(0);
    // The same title can exist independently in both companies.
    const mine = await b.ok('POST', '/risk/risks', highRisk('Alpha only risk'));
    expect(mine.id).not.toBe(risk.id);
    expect((await a.ok('GET', '/risk/risks')).length).toBe(1);
  });
});

describe('AI CEO questions answered from risk, quality and pipeline records', () => {
  it('says plainly when nothing is recorded (English and Tamil)', async () => {
    const c = await createCompany();
    const risks = await c.ok('POST', '/ceo/chat', { message: 'What are our top risks?' });
    expect(risks.answer).toContain('No risks are recorded');
    expect(risks.evidence).toEqual([]);
    expect(risks.dataGaps.join(' ')).toContain('Risk register');
    const quality = await c.ok('POST', '/ceo/chat', { message: 'How is quality this month?' });
    expect(quality.answer).toContain('No quality checks are recorded');
    expect(quality.answer).not.toMatch(/\d+(\.\d+)?%/);
    const opps = await c.ok('POST', '/ceo/chat', { message: 'What partnership opportunities are open?' });
    expect(opps.answer).toContain('No partnership');
    const ta = await c.ok('POST', '/ceo/chat', { message: 'நமது முக்கிய இடர்கள் என்ன?' });
    expect(ta.language).toBe('ta');
    expect(ta.answer).toContain('எந்த இடரும் பதிவு செய்யப்படவில்லை');
  });

  it('answers with recorded figures and evidence', async () => {
    const c = await createCompany('Evidence Traders');
    await c.ok('POST', '/risk/risks', highRisk('Flooding of the ground floor store', { category: 'safety' }));
    await c.ok('POST', '/risk/risks', { title: 'Staff turnover', category: 'people', likelihood: 3, impact: 3, mitigationPlan: 'Retention bonus' });
    await c.ok('POST', '/risk/quality/checks', { subject: 'Sarees', sampleSize: 80, defects: 8, result: 'fail' });
    await c.ok('POST', '/risk/opportunities', { organisation: 'Tiruppur Exporters', estimatedValue: 400000, nextStep: 'Site visit' });

    const risks = await c.ok('POST', '/ceo/chat', { message: 'What are our top risks?' });
    expect(risks.engine).toBe('rules');
    expect(risks.departmentsConsulted).toContain('risk');
    expect(risks.answer).toContain('Top 2 of 2');
    expect(risks.answer.indexOf('Flooding')).toBeLessThan(risks.answer.indexOf('Staff turnover'));
    expect(risks.answer).toContain('score 20');
    expect(risks.answer).toContain('no mitigation plan');
    expect(risks.evidence.some((e: any) => e.label === 'Risk register' && e.verified)).toBe(true);
    expect(risks.recommendations[0]).toContain('Flooding');

    const quality = await c.ok('POST', '/ceo/chat', { message: 'How is quality this month?' });
    expect(quality.answer).toContain('80 unit(s) inspected, 8 defect(s)');
    expect(quality.answer).toContain('defect rate 10%');
    expect(quality.answer).toContain('above your 5% threshold');
    expect(quality.evidence.some((e: any) => e.ref.startsWith('risk_quality_checks:'))).toBe(true);
    const taQuality = await c.ok('POST', '/ceo/chat', { message: 'இந்த மாதம் தரம் எப்படி உள்ளது?' });
    expect(taQuality.language).toBe('ta');
    expect(taQuality.answer).toContain('குறைபாடு விகிதம் 10%');

    const opps = await c.ok('POST', '/ceo/chat', { message: 'What partnership opportunities are open?' });
    expect(opps.answer).toContain('1 open opportunity');
    expect(opps.answer).toContain('Tiruppur Exporters');
    expect(opps.answer).toContain('not confirmed revenue');
    const taOpps = await c.ok('POST', '/ceo/chat', { message: 'எந்தக் கூட்டாண்மை வாய்ப்புகள் திறந்த நிலையில் உள்ளன?' });
    expect(taOpps.answer).toContain('Tiruppur Exporters');
  });
});

describe('Daily analysis', () => {
  it('finds nothing when nothing is recorded', async () => {
    const c = await createCompany();
    await c.ok('POST', '/ceo/analyze');
    expect((await c.ok('GET', '/ceo/insights')).filter((i: any) => i.department === 'risk')).toEqual([]);
  });

  it('reports unmitigated high risks, overdue reviews and corrective actions, a high defect rate and opportunities needing attention', async () => {
    const c = await createCompany('Analyzer Fabrics');
    const admin = await addUser(c, 'admin');
    const manager = await addUser(c, 'manager');
    const t = today();
    const high = await c.ok('POST', '/risk/risks', { title: 'Boiler failure', category: 'safety', likelihood: 5, impact: 5 });
    await c.ok('POST', '/risk/risks', { title: 'Old licence terms', category: 'compliance', likelihood: 2, impact: 2, mitigationPlan: 'Review yearly', reviewDate: addDays(t, -5) });
    await c.ok('POST', '/risk/risks', highRisk('Covered high risk', { mitigationPlan: 'Insurance in place', reviewDate: addDays(t, 60) }));
    await c.ok('POST', '/risk/quality/checks', { subject: 'Towels', sampleSize: 20, defects: 3, result: 'fail', checkDate: addDays(t, -3) });
    const ncr = await c.ok('POST', '/risk/quality/ncrs', { title: 'Uneven dyeing', severity: 'critical', dueDate: addDays(t, -2), owner: 'Kumar' });
    const noStep = await c.ok('POST', '/risk/opportunities', { organisation: 'No Step Ltd' });
    const stale = await c.ok('POST', '/risk/opportunities', { organisation: 'Quiet Partner', nextStep: 'Call back' });
    await c.db((db) => db.exec("UPDATE risk_opportunities SET last_activity_at = now() - interval '30 days' WHERE id = $1", [stale.id]));
    await c.ok('POST', '/risk/opportunities', { organisation: 'Healthy Partner', nextStep: 'Meeting booked', nextStepDate: addDays(t, 2) });

    // 3 defects in 20 units is 15%, but below the minimum sample of 30 — not judged yet.
    let run = await c.ok('POST', '/ceo/analyze');
    expect(run.errors).toEqual([]);
    let insights = (await c.ok('GET', '/ceo/insights')).filter((i: any) => i.department === 'risk');
    expect(insights.map((i: any) => i.kind).sort()).toEqual(['capa_overdue', 'high_risk_without_mitigation', 'opportunity_no_next_step', 'opportunity_stale', 'risk_review_overdue']);
    const unmitigated = insights.find((i: any) => i.kind === 'high_risk_without_mitigation');
    expect(unmitigated.title).toContain('Boiler failure');
    expect(unmitigated.severity).toBe('critical');
    expect(unmitigated.evidence[0].ref).toBe(`risk_risks:${high.id}`);
    expect(insights.find((i: any) => i.kind === 'capa_overdue').evidence[0].ref).toBe(`risk_ncrs:${ncr.id}`);
    expect(insights.find((i: any) => i.kind === 'opportunity_no_next_step').title).toContain(noStep.organisation);

    // Enough units inspected now: 5 defects in 60 units = 8.33% > 5%.
    await c.ok('POST', '/risk/quality/checks', { subject: 'Towels', sampleSize: 40, defects: 2, result: 'pass' });
    run = await c.ok('POST', '/ceo/analyze');
    expect(run.created).toBe(1);
    insights = (await c.ok('GET', '/ceo/insights')).filter((i: any) => i.department === 'risk');
    const defect = insights.find((i: any) => i.kind === 'defect_rate_high');
    expect(defect.title).toContain('8.33%');
    expect(defect.detail).toContain('5 defect(s) in 60 unit(s)');
    // Findings are not repeated.
    expect((await c.ok('POST', '/ceo/analyze')).created).toBe(0);

    // The alert threshold is a company setting (admins only).
    expect((await manager.request('PUT', '/risk/settings', { defectThresholdPct: 50 })).status).toBe(403);
    expect(await admin.ok('PUT', '/risk/settings', { defectThresholdPct: 10 })).toEqual({ defectThresholdPct: 10, defectMinSample: 30 });
    const chat = await c.ok('POST', '/ceo/chat', { message: 'How is quality this month?' });
    expect(chat.answer).toMatch(/within your 10% threshold|No quality checks/);
  });
});

describe('Dashboard, snapshot and declared screens', () => {
  it('serves a dashboard built from records and every list screen declared in the UI', async () => {
    const c = await createCompany('Screens Co');
    const empty = await c.ok('GET', '/departments/risk/dashboard');
    expect(empty.kpis.find((k: any) => k.key === 'live_risks').value).toBe(0);
    expect(empty.kpis.find((k: any) => k.key === 'defect_rate').value).toBe('—');
    expect(empty.charts).toEqual([]);

    await c.ok('POST', '/risk/risks', highRisk('Power cuts'));
    await c.ok('POST', '/risk/quality/checks', { subject: 'Bags', sampleSize: 100, defects: 2, result: 'pass' });
    await c.ok('POST', '/risk/opportunities', { organisation: 'Mall Kiosk', estimatedValue: 90000 });
    const d = await c.ok('GET', '/departments/risk/dashboard');
    expect(d.kpis.find((k: any) => k.key === 'high_open').value).toBe(1);
    expect(d.kpis.find((k: any) => k.key === 'defect_rate').value).toBe(2);
    expect(d.kpis.find((k: any) => k.key === 'pipeline_value')).toMatchObject({ value: 90000, verified: false });
    expect(d.charts.map((x: any) => x.key)).toEqual(['risks_by_category', 'defect_rate_by_month', 'opportunities_by_stage']);
    const matrix = d.tables.find((x: any) => x.key === 'risk_matrix');
    expect(matrix.rows.find((r: any) => r.likelihood === 4).impact_5).toBe(1);
    expect(d.notices.some((n: any) => n.level === 'limitation')).toBe(true);

    const overview = await c.ok('GET', '/ceo/overview');
    const snap = overview.snapshots.find((s: any) => s.department === 'risk');
    expect(snap.metrics.map((m: any) => m.key)).toEqual(expect.arrayContaining(['live_risks', 'high_open', 'defect_rate_30d', 'open_opportunities']));
    expect(snap.highlights.join(' ')).toContain('no mitigation plan');

    const { ui } = await c.ok('GET', '/departments/risk/ui');
    expect(ui.resources.length).toBeGreaterThanOrEqual(6);
    for (const r of ui.resources) {
      const rows = await c.ok('GET', r.list.path);
      expect(Array.isArray(rows)).toBe(true);
      if (rows.length) for (const col of r.list.columns) expect(Object.keys(rows[0])).toContain(col.key);
    }
  });
});
