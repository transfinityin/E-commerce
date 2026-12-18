import { afterAll, describe, expect, it } from 'vitest';
import { addDays, startOfMonth, todayInTz } from '@transfinity/shared';
import { getRequestHandler, registerRequestHandler, requestDepartment, runAgent, type LlmProvider } from '@transfinity/ai-core';
import { addUser, closeApp, createCompany, type Client } from '../../../tests/helpers/app';
import { buildUtmUrl, parsePeriod, rankCampaigns } from '../src/index';

afterAll(closeApp);

const today = (c: Client) => todayInTz(c.company.timezone ?? 'Asia/Kolkata');
const decide = (founder: Client, approvalId: string, decision: 'approve' | 'reject', note?: string) => founder.ok('POST', `/approvals/${approvalId}/decision`, { decision, note });
const newCampaign = (c: Client, extra: Record<string, unknown> = {}) => c.ok('POST', '/marketing/campaigns', { name: 'Pongal Reels', channel: 'instagram', objective: '50 enquiries', budget: 20000, ...extra });
const ledger = (c: Client, campaignId: string) => c.db((db) => db.query('SELECT kind, details FROM mkt_approved_actions WHERE campaign_id = $1 ORDER BY created_at', [campaignId]));

describe('Marketing — campaigns need Founder approval to launch or change budget', () => {
  it('a manager launch request stays pending and changes nothing until the Founder approves', async () => {
    const c = await createCompany('Mkt Launch Co');
    const manager = await addUser(c, 'manager');
    const camp = await newCampaign(manager, { utmSource: 'Instagram', utmMedium: 'Paid Social', utmCampaign: 'Pongal 2027' });
    expect(camp.status).toBe('draft');
    expect(camp.utm_medium).toBe('paid_social');

    // Drafts are freely editable, including the budget.
    expect((await manager.ok('PATCH', `/marketing/campaigns/${camp.id}`, { budget: 25000 })).budget).toBe(25000);

    const req = await manager.ok('POST', `/marketing/campaigns/${camp.id}/launch`);
    expect(req.executed).toBe(false);
    expect(req.approval.status).toBe('pending');
    expect(req.approval.actionType).toBe('marketing.launch_campaign');
    expect(req.approval.costEstimate).toBe(25000);
    // Finance is asked for a budget check; its answer or the data gap is in the proposal.
    expect(req.approval.summary).toMatch(/Finance budget check|DATA GAP/);
    expect(req.campaign.status).toBe('pending');
    expect(await ledger(c, camp.id)).toEqual([]);
    expect((await c.ok('GET', `/marketing/campaigns/${camp.id}`)).launched_at).toBeNull();
    // While it waits it cannot be edited, launched twice, or approved by the requester.
    expect((await manager.patch(`/marketing/campaigns/${camp.id}`, { budget: 99999 })).status).toBe(409);
    expect((await manager.post(`/marketing/campaigns/${camp.id}/launch`)).status).toBe(409);
    expect((await manager.post(`/approvals/${req.approval.id}/decision`, { decision: 'approve' })).status).toBe(403);

    const done = await decide(c, req.approval.id, 'approve');
    expect(done.status).toBe('executed');
    expect(done.verified).toBe(true);
    expect(done.executionResult.platformLaunch).toBe('manual');
    const after = await c.ok('GET', `/marketing/campaigns/${camp.id}`);
    expect(after.status).toBe('active');
    expect(after.launched_at).toBeTruthy();
    expect(after.approved_actions.map((a: any) => a.kind)).toEqual(['launch']);
  });

  it('a rejected launch leaves the campaign a draft and records the decision', async () => {
    const c = await createCompany();
    const manager = await addUser(c, 'manager');
    const camp = await newCampaign(manager);
    const req = await manager.ok('POST', `/marketing/campaigns/${camp.id}/launch`);
    const rejected = await decide(c, req.approval.id, 'reject', 'Too expensive this month');
    expect(rejected.status).toBe('rejected');
    const row = (await c.ok('GET', '/marketing/campaigns')).find((x: any) => x.id === camp.id);
    expect(row.status).toBe('draft');
    expect(row.review_note).toContain('Too expensive this month');
    expect(row.launched_at).toBeNull();
    expect(await ledger(c, camp.id)).toEqual([]);
  });

  it('the Founder launching directly is an explicit approval; budget changes and resuming go through approval too', async () => {
    const c = await createCompany();
    const manager = await addUser(c, 'manager');
    const camp = await newCampaign(c, { budget: 10000 });
    const direct = await c.ok('POST', `/marketing/campaigns/${camp.id}/launch`);
    expect(direct.executed).toBe(true);
    expect(direct.approval.origin).toBe('founder_direct');
    expect(direct.campaign.status).toBe('active');

    // A launched budget cannot be edited directly, not even by the Founder through PATCH.
    expect((await c.patch(`/marketing/campaigns/${camp.id}`, { budget: 50000 })).status).toBe(409);

    const ask = await manager.ok('POST', `/marketing/campaigns/${camp.id}/budget`, { newBudget: 18000, reason: 'Reels are converting well' });
    expect(ask.executed).toBe(false);
    expect(ask.approval.costEstimate).toBe(8000);
    expect(ask.campaign.budget).toBe(10000);
    await decide(c, ask.approval.id, 'reject', 'Wait for month end');
    expect((await c.ok('GET', `/marketing/campaigns/${camp.id}`)).budget).toBe(10000);

    const ask2 = await manager.ok('POST', `/marketing/campaigns/${camp.id}/budget`, { newBudget: 15000, reason: 'Smaller increase' });
    expect((await c.ok('GET', `/marketing/campaigns/${camp.id}`)).budget).toBe(10000);
    const done = await decide(c, ask2.approval.id, 'approve');
    expect(done.status).toBe('executed');
    expect(done.verified).toBe(true);
    expect((await c.ok('GET', `/marketing/campaigns/${camp.id}`)).budget).toBe(15000);
    expect((await ledger(c, camp.id)).map((r: any) => r.kind)).toEqual(['launch', 'budget_change']);

    // Pausing is direct (stops spend); resuming commits spend again → approval, and a rejection restores "paused".
    expect((await manager.ok('POST', `/marketing/campaigns/${camp.id}/pause`)).status).toBe('paused');
    const resume = await manager.ok('POST', `/marketing/campaigns/${camp.id}/launch`);
    expect(resume.executed).toBe(false);
    expect(resume.campaign.status).toBe('pending');
    await decide(c, resume.approval.id, 'reject');
    expect((await c.ok('GET', `/marketing/campaigns/${camp.id}`)).status).toBe('paused');
    expect((await manager.ok('POST', `/marketing/campaigns/${camp.id}/complete`)).status).toBe('completed');
    expect((await manager.post(`/marketing/campaigns/${camp.id}/launch`)).status).toBe(409);
  });

  it('the database itself refuses to activate a campaign or write the action ledger without an executing approval', async () => {
    const c = await createCompany();
    const camp = await newCampaign(c);
    await expect(c.db((db) => db.exec("UPDATE mkt_campaigns SET status = 'active' WHERE id = $1", [camp.id]))).rejects.toThrow(/founder approval required/);
    await expect(c.db((db) => db.insert('mkt_campaigns', { name: 'Sneaky', channel: 'facebook', status: 'active' }))).rejects.toThrow(/founder approval required/);
    await c.ok('POST', `/marketing/campaigns/${camp.id}/launch`);
    await expect(c.db((db) => db.exec('UPDATE mkt_campaigns SET budget = 999999 WHERE id = $1', [camp.id]))).rejects.toThrow(/founder approval required/);
    const executed = await c.db((db) => db.one<{ id: string }>("SELECT id FROM approvals WHERE action_type = 'marketing.launch_campaign' AND status = 'executed' LIMIT 1"));
    await expect(c.db((db) => db.insert('mkt_approved_actions', { approval_id: executed.id, kind: 'launch', campaign_id: camp.id }))).rejects.toThrow(/founder approval required/);
  });

  it('includes the Finance budget-check answer in the proposal, or states the data gap when Finance does not answer', async () => {
    const c = await createCompany();
    const manager = await addUser(c, 'manager');
    if (!getRequestHandler('finance', 'budget_check')) {
      const first = await manager.ok('POST', `/marketing/campaigns/${(await newCampaign(manager, { name: 'Gap campaign' })).id}/launch`);
      expect(first.approval.summary).toContain('DATA GAP');
      expect(first.approval.risks.join(' ')).toContain('not verified by Finance');
      // Stand-in for the Finance department's handler (Finance is not loaded in this isolated run).
      registerRequestHandler('finance', 'budget_check', async ({ payload }) => ({
        response: { known: true, affordable: payload.amount <= 5000, cashBalance: 5000, budgetRemaining: null, basis: 'test ledger: cash 5000' },
        evidence: [{ kind: 'record', label: 'Finance ledger (test stand-in)', ref: 'fin:test', verified: true }],
      }));
      try {
        const second = await manager.ok('POST', `/marketing/campaigns/${(await newCampaign(manager, { name: 'Checked campaign' })).id}/launch`);
        expect(second.approval.summary).toContain('NOT AFFORDABLE');
        expect(second.approval.summary).toContain('test ledger: cash 5000');
        expect(second.approval.risks.join(' ')).toContain('NOT affordable');
        expect(second.approval.evidence.some((e: any) => e.label.includes('Finance ledger'))).toBe(true);
        expect(second.approval.status).toBe('pending'); // the answer informs the Founder; it never approves anything
        const orchestration = await c.ok('GET', '/ceo/orchestration');
        expect(orchestration.some((r: any) => r.from_department === 'marketing' && r.to_department === 'finance' && r.type === 'budget_check' && r.status === 'completed')).toBe(true);
      } finally {
        registerRequestHandler('finance', 'budget_check', undefined as any);
      }
    } else {
      const req = await manager.ok('POST', `/marketing/campaigns/${(await newCampaign(manager)).id}/launch`);
      expect(req.approval.summary).toMatch(/Finance budget check|DATA GAP/);
    }
  });

  it('an agent can only propose a launch — the campaign waits for the Founder', async () => {
    const c = await createCompany();
    const camp = await newCampaign(c);
    let turn = 0;
    const provider: LlmProvider = {
      id: 'scripted',
      model: 'scripted-test',
      complete: async () =>
        turn++ === 0
          ? { text: '', toolCalls: [{ id: 't1', name: 'marketing__propose_campaign_launch', input: { campaignId: camp.id } }], stopReason: 'tool_use' }
          : { text: 'I asked the Founder to approve the launch.', toolCalls: [], stopReason: 'end' },
    };
    const res = await c.db((db) => runAgent({ db, input: 'Launch the Pongal campaign', trigger: 'job', provider }));
    expect(res.proposals).toHaveLength(1);
    expect(res.proposals[0].status).toBe('pending');
    const row = await c.ok('GET', `/marketing/campaigns/${camp.id}`);
    expect(row.status).toBe('pending');
    expect(row.approved_actions).toEqual([]);
    const approval = (await c.ok('GET', `/approvals/${res.proposals[0].id}`)).approval;
    expect(approval.origin).toBe('ai_proposal');
    expect(approval.requestedByType).toBe('agent');
  });
});

describe('Marketing — content calendar and publishing', () => {
  it('draft → pending approval → rejected → revised → approved (publish manually) → marked as published', async () => {
    const c = await createCompany('Mkt Content Co');
    const employee = await addUser(c, 'employee');
    const date = addDays(today(c), 2);
    const post = await employee.ok('POST', '/marketing/posts', { channel: 'instagram', title: 'Pongal offer', content: 'Flat 20% off on silk sarees this Pongal!', scheduledDate: date });
    expect(post.status).toBe('draft');

    const req = await employee.ok('POST', `/marketing/posts/${post.id}/submit`);
    expect(req.executed).toBe(false);
    expect(req.approval.actionType).toBe('marketing.publish_post');
    expect(req.approval.summary).toContain('Flat 20% off on silk sarees');
    expect(req.post.status).toBe('pending_approval');
    expect(req.post.approved_at).toBeNull();
    expect((await employee.patch(`/marketing/posts/${post.id}`, { content: 'changed while pending' })).status).toBe(409);
    expect((await employee.post(`/marketing/posts/${post.id}/mark-published`, { publicUrl: 'https://instagram.com/p/x' })).status).toBe(409);

    await decide(c, req.approval.id, 'reject', 'Discount is 15%, not 20%');
    const back = await employee.ok('GET', `/marketing/posts/${post.id}`);
    expect(back.status).toBe('draft');
    expect(back.review_note).toContain('Discount is 15%');
    expect(back.published_at).toBeNull();

    await employee.ok('PATCH', `/marketing/posts/${post.id}`, { content: 'Flat 15% off on silk sarees this Pongal!' });
    const req2 = await employee.ok('POST', `/marketing/posts/${post.id}/submit`);
    const done = await decide(c, req2.approval.id, 'approve');
    expect(done.status).toBe('executed');
    expect(done.executionResult.publishing).toBe('manual');
    expect(done.verification.details).toContain('NOT published yet');
    const approved = await employee.ok('GET', `/marketing/posts/${post.id}`);
    expect(approved.status).toBe('approved');
    expect(approved.status_label).toBe('Approved — publish manually');
    expect(approved.published_at).toBeNull();
    // The approved wording is frozen, also at database level.
    expect((await employee.patch(`/marketing/posts/${post.id}`, { content: 'Flat 50% off!' })).status).toBe(409);
    await expect(c.db((db) => db.exec("UPDATE mkt_posts SET content = 'Flat 50% off!' WHERE id = $1", [post.id]))).rejects.toThrow(/founder approval required/);

    expect((await employee.post(`/marketing/posts/${post.id}/mark-published`, { publicUrl: 'not a url' })).status).toBe(400);
    const published = await employee.ok('POST', `/marketing/posts/${post.id}/mark-published`, { publicUrl: 'https://www.instagram.com/p/abc123/' });
    expect(published.status).toBe('published');
    expect(published.published_url).toBe('https://www.instagram.com/p/abc123/');
    expect(published.published_recorded_by).toBe(employee.user.id);
    expect(published.published_at).toBeTruthy();

    const calendar = await c.ok('GET', `/marketing/posts?from=${date}&to=${date}`);
    expect(calendar).toHaveLength(1);
  });

  it('a draft can never be marked approved or published without the approval engine', async () => {
    const c = await createCompany();
    const post = await c.ok('POST', '/marketing/posts', { channel: 'facebook', content: 'Hello' });
    await expect(c.db((db) => db.exec("UPDATE mkt_posts SET status = 'approved' WHERE id = $1", [post.id]))).rejects.toThrow(/founder approval required/);
    await expect(c.db((db) => db.exec("UPDATE mkt_posts SET status = 'published' WHERE id = $1", [post.id]))).rejects.toThrow(/founder approval required/);
    const direct = await c.ok('POST', `/marketing/posts/${post.id}/submit`);
    expect(direct.executed).toBe(true);
    expect(direct.post.status).toBe('approved');
    expect((await c.del(`/marketing/posts/${post.id}`)).status).toBe(409);
  });
});

describe('Marketing — metrics, CSV import and report math', () => {
  async function seed(c: Client) {
    const t = today(c);
    const a = await newCampaign(c, { name: 'Alpha Reels', channel: 'instagram', budget: 6000 });
    const b = await newCampaign(c, { name: 'Beta Ads', channel: 'facebook', budget: 10000 });
    const csv = [
      'Date,Channel,Campaign,Views,Reach,Clicks,Leads,Conversions,Spend,Revenue',
      `${t},instagram,Alpha Reels,6000,4000,300,30,15,3000,9000`,
      `${addDays(t, -1)},,Alpha Reels,4000,2500,200,20,10,"2,000",6000`,
      `${t},facebook,Beta Ads,20000,15000,400,20,4,8000,4000`,
      `${addDays(t, -8)},instagram,,9000,7000,90,0,0,0,0`,
      'not-a-date,instagram,,1,1,1,1,1,1,1',
      `${t},instagram,Ghost Campaign,1,1,1,1,1,1,1`,
      `${t},tiktok,,1,1,1,1,1,1,1`,
      `${t},youtube,,-5,1,1,1,1,1,1`,
      `${t},facebook,Beta Ads,1,1,1,1,1,1,1`,
    ].join('\n');
    const res = await c.upload('/marketing/metrics/import', { filename: 'export.csv', contentType: 'text/csv', data: csv });
    return { t, a, b, res };
  }

  it('imports valid CSV rows, reports invalid ones by row number and labels the source', async () => {
    const c = await createCompany('Mkt Metrics Co');
    const { res, t } = await seed(c);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ totalRows: 9, imported: 4, replaced: 0, skipped: 5 });
    expect(res.body.errors.map((e: any) => e.row)).toEqual([6, 7, 8, 9, 10]);
    expect(res.body.errors[0].message).toContain('not a valid date');
    expect(res.body.errors[1].message).toContain('Ghost Campaign');
    expect(res.body.errors[2].message).toContain('unknown channel');
    expect(res.body.errors[3].message).toContain('impressions');
    expect(res.body.errors[4].message).toContain('duplicate');
    const rows = await c.ok('GET', '/marketing/metrics');
    expect(rows).toHaveLength(4);
    expect(rows.every((r: any) => r.source === 'csv')).toBe(true);
    expect((await c.ok('GET', '/marketing/metrics/imports'))[0].rows).toBe(4);

    // Manual entry for the same day/channel/campaign replaces the earlier row instead of double counting.
    const manual = await c.ok('POST', '/marketing/metrics', { date: addDays(t, -8), channel: 'instagram', impressions: 10000, reach: 7000, clicks: 100 });
    expect(manual.replaced_existing).toBe(true);
    expect(manual.source).toBe('manual');
    expect(await c.ok('GET', '/marketing/metrics')).toHaveLength(4);
    expect((await c.post('/marketing/metrics', { date: t, impressions: 5 })).status).toBe(400); // neither channel nor campaign
    expect((await c.post('/marketing/metrics/import-text', { csv: 'channel,views\ninstagram,5' })).status).toBe(400);
    const pasted = await c.ok('POST', '/marketing/metrics/import-text', { csv: `date,channel,views\n${addDays(t, -9)},youtube,700` });
    expect(pasted.imported).toBe(1);
  });

  it('computes CTR, CPC, CPL, conversion rate, ROAS and ROI exactly from the recorded rows', async () => {
    const c = await createCompany();
    const { t, a, b } = await seed(c);
    const report = await c.ok('GET', `/marketing/reports/campaigns?from=${addDays(t, -6)}&to=${t}`);
    const alpha = report.find((r: any) => r.id === a.id);
    const beta = report.find((r: any) => r.id === b.id);
    expect(alpha).toMatchObject({ impressions: 10000, reach: 6500, clicks: 500, leads: 50, conversions: 25, spend: 5000, revenue: 15000, ctr: 5, cpc: 10, cpl: 100, conversion_rate: 5, roas: 3, roi: 200, sources: 'csv' });
    expect(beta).toMatchObject({ impressions: 20000, clicks: 400, leads: 20, conversions: 4, spend: 8000, revenue: 4000, ctr: 2, cpc: 20, cpl: 400, conversion_rate: 1, roas: 0.5, roi: -50 });

    const best = await c.ok('GET', `/marketing/reports/best-campaign?from=${addDays(t, -6)}&to=${t}`);
    expect(best.basis).toBe('roi');
    expect(best.basisExplanation).toContain('(revenue − spend) ÷ spend');
    expect(best.best.id).toBe(a.id);
    expect(best.ranking.map((r: any) => r.name)).toEqual(['Alpha Reels', 'Beta Ads']);

    const channels = await c.ok('GET', `/marketing/reports/channels?from=${addDays(t, -6)}&to=${t}`);
    expect(channels.find((r: any) => r.channel === 'instagram')).toMatchObject({ impressions: 10000, clicks: 500, ctr: 5 });

    // Instagram this week (10,000) vs the 7 days before (9,000): +11.1%.
    const views = await c.ok('GET', `/marketing/reports/channel-views?channel=instagram&from=${addDays(t, -6)}&to=${t}`);
    expect(views.impressions).toBe(10000);
    expect(views.previous).toMatchObject({ from: addDays(t, -13), to: addDays(t, -7), impressions: 9000 });
    expect(views.changePct).toBe(11.1);

    const spend = await c.ok('GET', `/marketing/reports/spend?from=${addDays(t, -6)}&to=${t}`);
    expect(spend.spend).toBe(13000);
    expect(spend.byChannel).toEqual([{ channel: 'facebook', spend: 8000 }, { channel: 'instagram', spend: 5000 }]);

    // A period with no rows gives nulls, not invented ratios.
    const empty = await c.ok('GET', `/marketing/reports/campaigns?from=${addDays(t, -400)}&to=${addDays(t, -390)}`);
    expect(empty.find((r: any) => r.id === a.id)).toMatchObject({ spend: 0, ctr: null, roas: null, roi: null, metric_rows: 0 });
    expect((await c.ok('GET', `/marketing/reports/best-campaign?from=${addDays(t, -400)}&to=${addDays(t, -390)}`)).best).toBeNull();
  });

  it('ranks on the strongest basis the data supports (pure function) and parses periods', () => {
    const row = (name: string, o: Record<string, number | null>) => ({ name, channel: 'instagram' as const, impressions: 0, reach: 0, clicks: 0, leads: 0, conversions: 0, spend: 0, revenue: 0, metric_rows: 1, last_metric_date: null, sources: 'manual', ctr: null, cpc: null, cpl: null, conversion_rate: null, roas: null, roi: null, ...o });
    const byCpl = rankCampaigns([row('A', { spend: 1000, leads: 10, cpl: 100 }), row('B', { spend: 1000, leads: 20, cpl: 50 }), row('C', { leads: 99 })]);
    expect(byCpl.basis).toBe('cpl');
    expect(byCpl.ranked.map((r) => r.name)).toEqual(['B', 'A']);
    expect(byCpl.unranked.map((r) => r.name)).toEqual(['C']);
    expect(rankCampaigns([row('A', { impressions: 5 }), row('B', { impressions: 9 })]).basis).toBe('impressions');
    expect(rankCampaigns([{ ...row('A', {}), metric_rows: 0 }]).basis).toBeNull();
    expect(parsePeriod('how much this month', '2026-12-18', 'last30')).toMatchObject({ from: '2026-12-01', to: '2026-12-18' });
    expect(parsePeriod('கடந்த மாதம் செலவு', '2026-03-10')).toMatchObject({ from: '2026-02-01', to: '2026-02-28' });
    expect(parsePeriod('anything', '2026-12-18', 'last7')).toMatchObject({ from: '2026-12-12', to: '2026-12-18' });
  });

  it('builds UTM links (pure function + stored links)', async () => {
    expect(buildUtmUrl({ baseUrl: 'https://shop.example.com/offer?ref=1&utm_source=old#top', source: ' Instagram ', medium: 'Paid Social', campaign: 'Pongal 2027', content: 'Reel A' })).toBe(
      'https://shop.example.com/offer?ref=1&utm_source=instagram&utm_medium=paid_social&utm_campaign=pongal_2027&utm_content=reel_a#top',
    );
    expect(() => buildUtmUrl({ baseUrl: 'ftp://x.example.com', source: 'a', medium: 'b', campaign: 'c' })).toThrow();
    const c = await createCompany();
    expect((await c.ok('POST', '/marketing/utm/build', { baseUrl: 'https://example.com', source: 'fb', medium: 'cpc', campaign: 'x' })).url).toBe('https://example.com/?utm_source=fb&utm_medium=cpc&utm_campaign=x');
    expect((await c.post('/marketing/utm/build', { baseUrl: 'not-a-url-at-all', source: 'fb', medium: 'cpc', campaign: 'x' })).status).toBe(400);
    const saved = await c.ok('POST', '/marketing/utm-links', { baseUrl: 'https://example.com/sale', source: 'WhatsApp', medium: 'broadcast', campaign: 'New Year', label: 'Broadcast link' });
    expect(saved.full_url).toBe('https://example.com/sale?utm_source=whatsapp&utm_medium=broadcast&utm_campaign=new_year');
    expect(await c.ok('GET', '/marketing/utm-links')).toHaveLength(1);
    await c.ok('DELETE', `/marketing/utm-links/${saved.id}`);
    expect(await c.ok('GET', '/marketing/utm-links')).toHaveLength(0);
  });

  it('answers the Founder’s questions from the recorded rows in English and Tamil', async () => {
    const c = await createCompany('Mkt Chat Co');
    const { t } = await seed(c);
    const best = await c.ok('POST', '/ceo/chat', { message: 'Which campaign performed best?' });
    expect(best.engine).toBe('rules');
    expect(best.answer).toContain('"Alpha Reels"');
    expect(best.answer).toContain('ROI 200%');
    expect(best.answer).toContain('Ranking basis: ROI');
    expect(best.answer).toMatch(/no live platform connection/);
    expect(best.evidence.some((e: any) => String(e.ref).startsWith('mkt_metrics:'))).toBe(true);
    expect(best.departmentsConsulted).toContain('marketing');

    const bestTa = await c.ok('POST', '/ceo/chat', { message: 'எந்த பிரச்சாரம் சிறப்பாக செயல்பட்டது?' });
    expect(bestTa.language).toBe('ta');
    expect(bestTa.answer).toContain('சிறப்பாகச் செயல்பட்ட பிரச்சாரம்: "Alpha Reels"');

    const views = await c.ok('POST', '/ceo/chat', { message: 'How many views did Instagram get?' });
    expect(views.answer).toContain('Instagram got 10,000 views');
    expect(views.answer).toContain('9,000 views');
    expect(views.answer).toContain('+11.1%');
    expect(views.answer).toContain('Not a live Instagram connection');
    const viewsTa = await c.ok('POST', '/ceo/chat', { message: 'இன்ஸ்டாகிராம் எத்தனை பார்வைகள் பெற்றது?' });
    expect(viewsTa.answer).toContain('10,000 பார்வைகள்');

    const monthSpend = [
      [t, 3000],
      [addDays(t, -1), 2000],
      [t, 8000],
    ].filter(([d]) => (d as string) >= startOfMonth(t)).reduce((n, [, s]) => n + (s as number), 0);
    const spend = await c.ok('POST', '/ceo/chat', { message: 'How much did we spend on marketing this month?' });
    expect(spend.answer).toContain(`Recorded marketing spend for this month (${startOfMonth(t)} to ${t}): ₹${monthSpend.toLocaleString('en-IN')}`);
    expect(spend.answer).toContain('not reconciled with the Finance ledger');
    const spendTa = await c.ok('POST', '/ceo/chat', { message: 'இந்த மாதம் மார்க்கெட்டிங்கிற்கு எவ்வளவு செலவு செய்தோம்?' });
    expect(spendTa.answer).toContain('பதிவான மார்க்கெட்டிங் செலவு');
  });

  it('says plainly when nothing is recorded instead of guessing', async () => {
    const c = await createCompany();
    const best = await c.ok('POST', '/ceo/chat', { message: 'Which campaign performed best?' });
    expect(best.answer).toContain('No campaigns exist yet, so I cannot say which campaign performed best');
    expect(best.dataGaps.join(' ')).toContain('No campaigns exist yet');
    const views = await c.ok('POST', '/ceo/chat', { message: 'How many views did Instagram get this week?' });
    expect(views.answer).toContain('No Instagram metrics are recorded');
    expect(views.answer).toContain('no live Instagram connection');
    const spend = await c.ok('POST', '/ceo/chat', { message: 'How much did we spend on marketing this month?' });
    expect(spend.answer).toContain('No marketing spend is recorded');
    const ta = await c.ok('POST', '/ceo/chat', { message: 'இன்ஸ்டாகிராம் எத்தனை பார்வைகள் பெற்றது?' });
    expect(ta.answer).toContain('அளவீடுகள் எதுவும் பதிவாகவில்லை');
  });
});

describe('Marketing — analyzers, orchestration, dashboard, isolation', () => {
  it('finds over-budget, low-ROAS, stale-metrics and empty-calendar situations from real records', async () => {
    const c = await createCompany('Mkt Insight Co');
    const t = today(c);
    const camp = await newCampaign(c, { name: 'Leaky Ads', channel: 'google_ads', budget: 1000 });
    await c.ok('POST', `/marketing/campaigns/${camp.id}/launch`);
    await c.ok('POST', '/marketing/metrics', { date: addDays(t, -5), campaignId: camp.id, impressions: 5000, clicks: 100, leads: 2, spend: 1500, revenue: 600 });

    const run = await c.ok('POST', '/ceo/analyze');
    expect(run.errors).toEqual([]);
    const insights = (await c.ok('GET', '/ceo/insights')).filter((i: any) => i.department === 'marketing');
    const kinds = insights.map((i: any) => i.kind).sort();
    expect(kinds).toEqual(['campaign_low_roas', 'campaign_over_budget', 'content_calendar_empty', 'data_gap']);
    const over = insights.find((i: any) => i.kind === 'campaign_over_budget');
    expect(over.detail).toContain('150%');
    expect(over.evidence[0].ref).toBe(`mkt_metrics:campaign_id=${camp.id}`);
    expect(insights.find((i: any) => i.kind === 'campaign_low_roas').title).toContain('ROAS 0.4');
    expect(insights.find((i: any) => i.kind === 'data_gap').title).toContain(addDays(t, -5));
    // Same findings are not reported twice.
    expect((await c.ok('POST', '/ceo/analyze')).created).toBe(0);

    // Scheduling a post and entering fresh metrics removes the reasons; a company with no data gets nothing.
    const quiet = await createCompany();
    await quiet.ok('POST', '/ceo/analyze');
    expect((await quiet.ok('GET', '/ceo/insights')).filter((i: any) => i.department === 'marketing')).toEqual([]);
  });

  it('answers campaign_summary requests from other departments through the orchestration layer', async () => {
    const c = await createCompany();
    const t = today(c);
    const camp = await newCampaign(c, { name: 'Summary Camp', budget: 500 });
    await c.ok('POST', '/marketing/metrics', { date: t, campaignId: camp.id, leads: 4, spend: 200, revenue: 500 });
    const res = await c.db((db) => requestDepartment(db, { from: 'ceo', to: 'marketing', type: 'campaign_summary', payload: { from: addDays(t, -1), to: t } }));
    expect(res.status).toBe('completed');
    expect(res.response!.campaigns).toEqual([{ id: camp.id, name: 'Summary Camp', channel: 'instagram', status: 'draft', spend: 200, leads: 4, revenue: 500, roi: 150 }]);
    expect(res.evidence.length).toBeGreaterThan(0);
    const bad = await c.db((db) => requestDepartment(db, { from: 'ceo', to: 'marketing', type: 'campaign_summary', payload: { from: 'yesterday' } }));
    expect(bad.status).toBe('failed');
  });

  it('serves a dashboard with charts, a snapshot, honest limitations and a UI whose list endpoints all work', async () => {
    const c = await createCompany();
    const t = today(c);
    const camp = await newCampaign(c);
    await c.ok('POST', '/marketing/metrics', { date: t, campaignId: camp.id, impressions: 1000, clicks: 50, leads: 5, spend: 400, revenue: 1200 });
    await c.ok('POST', '/marketing/personas', { name: 'Festival shopper', painPoints: 'Limited time to visit shops' });
    const persona = (await c.ok('GET', '/marketing/personas'))[0];
    expect((await c.ok('PATCH', `/marketing/personas/${persona.id}`, { preferredChannels: 'Instagram, WhatsApp' })).preferred_channels).toBe('Instagram, WhatsApp');

    const dash = await c.ok('GET', '/departments/marketing/dashboard');
    expect(dash.kpis.find((k: any) => k.key === 'spend').value).toBe(400);
    expect(dash.kpis.find((k: any) => k.key === 'roas').value).toBe(3);
    expect(dash.charts.map((ch: any) => ch.key)).toEqual(['daily', 'channel_views', 'campaign_leads', 'spend_share']);
    expect(dash.charts[0].data).toEqual([{ date: t, spend: 400, revenue: 1200, leads: 5, impressions: 1000 }]);
    expect(dash.notices.filter((n: any) => n.level === 'limitation').map((n: any) => n.text).join(' ')).toMatch(/No live connection to Instagram.*publish manually/s);
    expect(dash.features.some((f: any) => f.status === 'planned' && /Live social\/ads API sync/.test(f.name))).toBe(true);

    const overview = await c.ok('GET', '/ceo/overview');
    const snap = overview.snapshots.find((s: any) => s.department === 'marketing');
    expect(snap.metrics.find((m: any) => m.key === 'spend_month')).toMatchObject({ value: 400, verified: true });
    const emptySnap = (await (await createCompany()).ok('GET', '/ceo/overview')).snapshots.find((s: any) => s.department === 'marketing');
    expect(emptySnap.dataGaps.join(' ')).toContain('No marketing metrics are recorded this month');

    const ui = (await c.ok('GET', '/departments/marketing/ui')).ui;
    expect(ui.resources.length).toBeGreaterThanOrEqual(8);
    for (const r of ui.resources) {
      const list = await c.get(r.list.path);
      expect(list.status, r.list.path).toBe(200);
      expect(Array.isArray(list.body), r.list.path).toBe(true);
      if (list.body.length) for (const col of r.list.columns) expect(Object.keys(list.body[0]), `${r.key}.${col.key}`).toContain(col.key);
    }
    const approvalActions = ui.resources.flatMap((r: any) => r.rowActions ?? []).filter((a: any) => a.approval).map((a: any) => a.key);
    expect(approvalActions).toEqual(['launch', 'resume', 'budget', 'submit']);
  });

  it('keeps one company’s marketing data invisible and untouchable for another company', async () => {
    const a = await createCompany('Tenant A Mkt');
    const b = await createCompany('Tenant B Mkt');
    const t = today(a);
    const camp = await newCampaign(a);
    const post = await a.ok('POST', '/marketing/posts', { channel: 'instagram', content: 'Private draft' });
    const metric = await a.ok('POST', '/marketing/metrics', { date: t, campaignId: camp.id, spend: 100 });

    for (const path of ['/marketing/campaigns', '/marketing/posts', '/marketing/metrics', '/marketing/utm-links', '/marketing/personas', '/marketing/reports/campaigns', '/marketing/reports/channels']) {
      expect((await b.ok('GET', path)).length, path).toBe(0);
    }
    expect((await b.get(`/marketing/campaigns/${camp.id}`)).status).toBe(404);
    expect((await b.patch(`/marketing/campaigns/${camp.id}`, { name: 'Hijacked' })).status).toBe(404);
    expect((await b.post(`/marketing/campaigns/${camp.id}/launch`)).status).toBe(404);
    expect((await b.post(`/marketing/campaigns/${camp.id}/budget`, { newBudget: 1, reason: 'cross tenant' })).status).toBe(404);
    expect((await b.get(`/marketing/posts/${post.id}`)).status).toBe(404);
    expect((await b.post(`/marketing/posts/${post.id}/submit`)).status).toBe(404);
    expect((await b.del(`/marketing/metrics/${metric.id}`)).status).toBe(404);
    expect((await b.post('/marketing/metrics', { date: t, campaignId: camp.id, spend: 5 })).status).toBe(404);
    expect((await b.ok('GET', `/marketing/reports/spend?from=${t}&to=${t}`)).spend).toBe(0);
    const chat = await b.ok('POST', '/ceo/chat', { message: 'Which campaign performed best?' });
    expect(chat.answer).toContain('No campaigns exist yet');
    // Company A is untouched.
    expect((await a.ok('GET', `/marketing/campaigns/${camp.id}`)).name).toBe('Pongal Reels');
    // Viewers cannot write.
    const viewer = await addUser(a, 'viewer');
    expect((await viewer.post('/marketing/campaigns', { name: 'Nope', channel: 'instagram' })).status).toBe(403);
  });
});
