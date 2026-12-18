import { addDays, pctChange, startOfMonth } from '@transfinity/shared';
import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';
import { actions, analyzers, intents, requests, snapshot, tools } from './agent';
import { routes } from './routes';
import { CHANNEL_LABELS, MANUAL_PUBLISH_NOTICE, NO_LIVE_API_NOTICE, campaignReport, channelReport, listPosts, reconcilePending, spendSummary, type Channel } from './service';
import { ui } from './ui';

export { buildUtmUrl, rankCampaigns, parsePeriod } from './service';

/**
 * Digital Marketing.
 * Campaign planning, content calendar, metric entry / CSV import and performance reports.
 * Launching, budget changes and publishing always go through the Founder approval engine.
 * No social or ads platform API is connected in this build.
 */
export const marketingDepartment: DepartmentModule = {
  id: 'marketing',
  name: 'Digital Marketing',
  description: 'Campaigns, content calendar, channel and campaign metrics (manual entry / CSV), performance reports (CTR, CPC, CPL, ROAS, ROI) and UTM links. Launching, budget changes and publishing need Founder approval.',
  features: [
    { name: 'Campaign planning (drafts, UTM fields, budgets, dates)', status: 'working' },
    { name: 'Campaign launch / resume and budget changes through Founder approval', status: 'working', note: 'Approval marks the campaign active here; the campaign must be started by a person in the ad/social platform.' },
    { name: 'Finance budget check attached to launch and budget proposals', status: 'working', note: 'Asked through the AI CEO orchestration layer; if Finance does not answer the proposal states the data gap.' },
    { name: 'Content calendar with publish approval', status: 'working', note: 'Approved posts are marked "approved — publish manually"; a person publishes and records the public URL and time.' },
    { name: 'Daily metrics by manual entry and CSV import (source labelled)', status: 'working' },
    { name: 'Campaign and channel reports: CTR, CPC, CPL, conversion rate, ROAS, ROI; best campaign with ranking basis; period-over-period channel views', status: 'working' },
    { name: 'UTM link builder and saved links', status: 'working' },
    { name: 'Audience persona notes', status: 'working' },
    { name: 'Proactive checks: over budget, ROAS below 1, empty calendar, stale metrics', status: 'working' },
    { name: 'Live social/ads API sync (Instagram, Facebook, Google Ads, YouTube)', status: 'planned', note: 'Not connected. All metrics are typed in or imported from CSV.' },
    { name: 'Automatic publishing to social platforms', status: 'planned', note: 'Not built. Publishing is manual after Founder approval.' },
    { name: 'Content creation assistance (caption generation)', status: 'planned', note: 'Drafts are written by people; the agent can only save a draft it is given.' },
  ],
  tools,
  intents,
  actions,
  analyzers,
  requests,
  snapshot,
  ui,
  routes,
  async dashboard(db, company) {
    const d = emptyDashboard('marketing');
    await reconcilePending(db);
    const today = company.today;
    const monthStart = startOfMonth(today);
    const prevFrom = startOfMonth(addDays(monthStart, -1));
    const prevTo = addDays(prevFrom, Number(today.slice(8, 10)) - 1); // same number of days of the previous month
    const cur = await spendSummary(db, monthStart, today);
    const prev = await spendSummary(db, prevFrom, prevTo);
    const campaigns = await campaignReport(db, addDays(today, -29), today);
    const channels = await channelReport(db, addDays(today, -29), today);
    const daily = await db.query<any>(
      `SELECT metric_date AS date, sum(spend) AS spend, sum(revenue) AS revenue, sum(leads)::int AS leads, sum(impressions) AS impressions
       FROM mkt_metrics WHERE metric_date BETWEEN $1 AND $2 GROUP BY metric_date ORDER BY metric_date`,
      [addDays(today, -29), today],
    );
    const upcoming = await listPosts(db, { from: today, to: addDays(today, 14) });
    const counts = await db.one<any>(
      `SELECT (SELECT count(*)::int FROM mkt_campaigns WHERE status = 'active') AS active,
              (SELECT count(*)::int FROM mkt_campaigns WHERE status = 'pending') AS pending,
              (SELECT count(*)::int FROM mkt_posts WHERE status = 'approved') AS to_publish,
              (SELECT count(*)::int FROM mkt_posts WHERE status = 'pending_approval') AS posts_pending`,
    );
    const hasPrev = prev.metric_rows > 0;
    d.kpis = [
      { key: 'spend', label: 'Spend this month (recorded)', value: cur.spend, unit: company.currency, changePct: hasPrev ? pctChange(cur.spend, prev.spend) : null, hint: `vs ${prevFrom} to ${prevTo}`, verified: true },
      { key: 'revenue', label: 'Revenue this month (recorded)', value: cur.revenue, unit: company.currency, changePct: hasPrev ? pctChange(cur.revenue, prev.revenue) : null, verified: true },
      { key: 'leads', label: 'Leads this month (recorded)', value: cur.leads, changePct: hasPrev ? pctChange(cur.leads, prev.leads) : null, verified: true },
      { key: 'roas', label: 'ROAS this month', value: cur.spend > 0 ? Math.round((cur.revenue / cur.spend) * 100) / 100 : '—', hint: 'recorded revenue ÷ recorded spend', verified: cur.spend > 0 },
      { key: 'active', label: 'Active campaigns', value: counts.active, hint: counts.pending ? `${counts.pending} waiting for approval` : undefined, verified: true },
      { key: 'to_publish', label: 'Approved posts to publish manually', value: counts.to_publish, hint: counts.posts_pending ? `${counts.posts_pending} waiting for approval` : undefined, verified: true },
    ];
    d.charts = [
      { key: 'daily', title: 'Spend and revenue per day (last 30 days)', type: 'line', xKey: 'date', series: [{ key: 'spend', label: 'Spend' }, { key: 'revenue', label: 'Revenue' }], data: daily, note: 'From manually entered / CSV-imported rows. Days without rows are not shown.' },
      { key: 'channel_views', title: 'Impressions / views by channel (last 30 days)', type: 'bar', xKey: 'channel', series: [{ key: 'impressions', label: 'Impressions / views' }, { key: 'clicks', label: 'Clicks' }], data: channels.map((c) => ({ channel: CHANNEL_LABELS[c.channel as Channel], impressions: c.impressions, clicks: c.clicks })) },
      { key: 'campaign_leads', title: 'Leads and spend by campaign (last 30 days)', type: 'bar', xKey: 'campaign', series: [{ key: 'leads', label: 'Leads' }, { key: 'spend', label: 'Spend' }], data: campaigns.filter((c) => c.metric_rows > 0).map((c) => ({ campaign: c.name ?? '', leads: c.leads, spend: c.spend })) },
      { key: 'spend_share', title: 'Spend share by channel (this month)', type: 'pie', xKey: 'channel', series: [{ key: 'spend', label: 'Spend' }], data: cur.byChannel.map((c) => ({ channel: CHANNEL_LABELS[c.channel], spend: c.spend })) },
    ];
    d.tables = [
      {
        key: 'campaigns',
        title: 'Campaign performance (last 30 days)',
        columns: [
          { key: 'name', label: 'Campaign' },
          { key: 'channel', label: 'Channel' },
          { key: 'status', label: 'Status' },
          { key: 'spend', label: 'Spend' },
          { key: 'revenue', label: 'Revenue' },
          { key: 'leads', label: 'Leads' },
          { key: 'ctr', label: 'CTR %' },
          { key: 'cpl', label: 'CPL' },
          { key: 'roas', label: 'ROAS' },
          { key: 'roi', label: 'ROI %' },
          { key: 'sources', label: 'Source' },
        ],
        rows: campaigns as unknown as Record<string, unknown>[],
        emptyText: 'No campaigns yet.',
      },
      {
        key: 'upcoming',
        title: 'Content calendar — next 14 days',
        columns: [
          { key: 'scheduled_date', label: 'Date' },
          { key: 'channel', label: 'Channel' },
          { key: 'title', label: 'Title' },
          { key: 'status_label', label: 'Status' },
        ],
        rows: upcoming,
        emptyText: 'Nothing is scheduled for the next 14 days.',
      },
    ];
    d.notices.push({ level: 'limitation', text: NO_LIVE_API_NOTICE });
    d.notices.push({ level: 'limitation', text: MANUAL_PUBLISH_NOTICE });
    d.notices.push({ level: 'info', text: 'Launching or resuming a campaign, changing a committed budget and publishing a post always wait for the Founder’s Yes/No.' });
    if (cur.metric_rows === 0) d.notices.push({ level: 'warning', text: 'No metrics are recorded this month, so the figures above are zero because of missing data, not because of zero activity. Enter metrics or import a CSV.' });
    return d;
  },
};

export default marketingDepartment;
