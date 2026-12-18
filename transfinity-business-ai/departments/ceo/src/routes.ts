import { z } from 'zod';
import { AppError, EmergencyStopError, ROLE_SETS, notFound, type Language } from '@transfinity/shared';
import { audit } from '@transfinity/database';
import { idParams, type RouteKit } from '@transfinity/department-kit';
import { configuredProviderId, getRunTrace, listDepartmentRequests, listIntents, RULES_ENGINE_NOTICE, runAgent, runAnalyzers } from '@transfinity/ai-core';
import { collectSnapshots } from '@transfinity/ai-core';
import { requestAction } from '@transfinity/approval-engine';
import { answerOnboarding, getOnboarding } from './onboarding';
import { generateBriefing, getBriefing } from './briefing';

const lang = z.enum(['en', 'ta']).optional();

export function routes(kit: RouteKit): void {
  // ---------------- onboarding ----------------
  kit.route({
    method: 'GET',
    path: '/onboarding',
    roles: ROLE_SETS.admins,
    query: z.object({ lang }),
    handler: ({ db, query, company, user }) => getOnboarding(db, (query.lang ?? company.language) as Language, user.id),
  });
  kit.route({
    method: 'POST',
    path: '/onboarding/answer',
    roles: ROLE_SETS.admins,
    body: z.object({ questionId: z.string(), answer: z.any().optional(), skip: z.boolean().optional(), lang }),
    handler: ({ db, body, actor, company }) => answerOnboarding(db, actor, body, (body.lang ?? company.language) as Language),
  });

  // ---------------- conversation with the AI CEO ----------------
  kit.route({
    method: 'POST',
    path: '/chat',
    rateLimit: 40,
    body: z.object({
      message: z.string().min(1).max(4000),
      conversationId: z.uuid().optional(),
      channel: z.enum(['web', 'voice', 'desktop']).optional(),
      lang,
    }),
    async handler({ db, body, user }) {
      let conversationId = body.conversationId;
      if (conversationId) {
        const owned = await db.maybeOne('SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2', [conversationId, user.id]);
        if (!owned) throw notFound('Conversation');
      } else {
        const c = await db.one<{ id: string }>('INSERT INTO conversations (company_id, user_id, channel, title) VALUES ($1, $2, $3, $4) RETURNING id', [
          db.companyId,
          user.id,
          body.channel ?? 'web',
          body.message.slice(0, 80),
        ]);
        conversationId = c.id;
      }
      const history = (await db.query<{ role: 'user' | 'assistant'; content: string }>('SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 10', [conversationId])).reverse();
      await db.exec('INSERT INTO messages (company_id, conversation_id, role, content, language) VALUES ($1, $2, $3, $4, $5)', [db.companyId, conversationId, 'user', body.message, body.lang ?? 'en']);

      let result;
      try {
        result = await db.savepoint(() => runAgent({ db, input: body.message, trigger: 'chat', lang: body.lang as Language | undefined, conversationId, history }));
      } catch (err) {
        if (err instanceof EmergencyStopError) throw err;
        // Keep the conversation usable: report the failure honestly instead of inventing an answer.
        const message = err instanceof AppError ? err.message : 'The AI engine could not answer this right now.';
        result = {
          runId: null,
          agent: 'ceo',
          engine: 'none',
          model: null,
          answer: `${message} Nothing was changed. Please try again, or check Settings → AI.`,
          language: body.lang ?? 'en',
          evidence: [],
          dataGaps: [],
          recommendations: [],
          proposals: [],
          departmentsConsulted: [],
          steps: 0,
          engineNotice: null,
          warnings: [(err as Error).message],
        };
      }
      const msg = await db.one<{ id: string }>('INSERT INTO messages (company_id, conversation_id, role, content, language, meta) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id', [
        db.companyId,
        conversationId,
        'assistant',
        result.answer,
        result.language,
        JSON.stringify({ ...result, answer: undefined }),
      ]);
      await db.exec('UPDATE conversations SET updated_at = now() WHERE id = $1', [conversationId]);
      return { conversationId, messageId: msg.id, ...result };
    },
  });
  kit.route({
    method: 'GET',
    path: '/conversations',
    handler: ({ db, user }) => db.query('SELECT id, title, channel, created_at, updated_at FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 50', [user.id]),
  });
  kit.route({
    method: 'GET',
    path: '/conversations/:id/messages',
    params: idParams,
    async handler({ db, user, params }) {
      const owned = await db.maybeOne('SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2', [params.id, user.id]);
      if (!owned) throw notFound('Conversation');
      return db.query('SELECT id, role, content, language, meta, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at', [params.id]);
    },
  });
  kit.route({
    method: 'DELETE',
    path: '/conversations/:id',
    params: idParams,
    async handler({ db, user, params }) {
      const n = await db.exec('DELETE FROM conversations WHERE id = $1 AND user_id = $2', [params.id, user.id]);
      if (!n) throw notFound('Conversation');
      return { ok: true };
    },
  });
  kit.route({
    method: 'GET',
    path: '/suggestions',
    query: z.object({ lang }),
    handler: async ({ query }) => {
      const ta = query.lang === 'ta';
      return listIntents()
        .filter((i) => !i.id.endsWith('.fallback'))
        .map((i) => ({ id: i.id, department: i.department, description: i.description, example: (ta ? i.examples.find((e) => /[\u0B80-\u0BFF]/.test(e)) : i.examples.find((e) => !/[\u0B80-\u0BFF]/.test(e))) ?? i.examples[0] }));
    },
  });
  kit.route({
    method: 'GET',
    path: '/engine',
    handler: async ({ company }) => {
      const provider = (company as any).aiProvider === 'rules' ? 'rules' : configuredProviderId();
      return {
        provider,
        model: provider === 'rules' ? null : ((company as any).aiModel ?? process.env.AI_MODEL ?? null),
        isLanguageModel: provider !== 'rules',
        notice: provider === 'rules' ? RULES_ENGINE_NOTICE : null,
      };
    },
  });
  kit.route({
    method: 'GET',
    path: '/runs/:id',
    params: idParams,
    async handler({ db, params }) {
      const trace = await getRunTrace(db, params.id);
      if (!trace) throw notFound('Agent run');
      return trace;
    },
  });
  kit.route({ method: 'GET', path: '/runs', handler: ({ db }) => db.query('SELECT id, agent, trigger, engine, model, status, error, started_at, finished_at FROM agent_runs ORDER BY started_at DESC LIMIT 50') });

  // ---------------- briefing, insights, orchestration ----------------
  kit.route({
    method: 'GET',
    path: '/overview',
    async handler({ db, company }) {
      const snapshots = await collectSnapshots(db, company);
      const insights = await db.query("SELECT id, department, kind, severity, title, detail, recommendation, evidence, approval_id, created_at FROM insights WHERE status = 'new' ORDER BY (severity = 'critical') DESC, (severity = 'warning') DESC, created_at DESC LIMIT 10");
      const counts = await db.one<any>(
        `SELECT (SELECT count(*)::int FROM approvals WHERE status = 'pending') AS pending_approvals,
                (SELECT count(*)::int FROM notifications WHERE read_at IS NULL) AS unread_notifications,
                (SELECT count(*)::int FROM agent_runs WHERE started_at > now() - interval '24 hours') AS agent_runs_24h`,
      );
      const briefing = await getBriefing(db, company.today);
      return { company: { name: company.name, today: company.today, currency: company.currency }, snapshots, insights, counts, briefing };
    },
  });
  kit.route({
    method: 'GET',
    path: '/briefing',
    query: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }),
    async handler({ db, company, query }) {
      if (query.date && query.date !== company.today) return (await getBriefing(db, query.date)) ?? { date: query.date, missing: true };
      return (await getBriefing(db, company.today)) ?? generateBriefing(db, company);
    },
  });
  kit.route({ method: 'POST', path: '/briefing/generate', handler: ({ db, company }) => generateBriefing(db, company) });
  kit.route({ method: 'GET', path: '/briefings', handler: ({ db }) => db.query('SELECT id, briefing_date, summary, created_at FROM briefings ORDER BY briefing_date DESC LIMIT 60') });
  kit.route({
    method: 'GET',
    path: '/insights',
    query: z.object({ status: z.enum(['new', 'acknowledged', 'dismissed', 'actioned']).optional() }),
    handler: ({ db, query }) => db.query('SELECT * FROM insights WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT 100', [query.status ?? null]),
  });
  kit.route({
    method: 'POST',
    path: '/insights/:id/status',
    params: idParams,
    body: z.object({ status: z.enum(['acknowledged', 'dismissed', 'actioned']) }),
    async handler({ db, params, body, actor }) {
      const row = await db.maybeOne<any>('UPDATE insights SET status = $2 WHERE id = $1 RETURNING id, title', [params.id, body.status]);
      if (!row) throw notFound('Insight');
      await audit(db, actor, { action: `insight.${body.status}`, entityType: 'insight', entityId: row.id, summary: `Insight ${body.status}: ${row.title}` });
      return row;
    },
  });
  kit.route({ method: 'POST', path: '/analyze', rateLimit: 10, handler: ({ db }) => runAnalyzers(db) });
  kit.route({ method: 'GET', path: '/orchestration', handler: ({ db }) => listDepartmentRequests(db, 100) });

  // ---------------- Founder rules / policies (consequential → approval engine) ----------------
  kit.route({
    method: 'POST',
    path: '/policies',
    roles: ROLE_SETS.managers,
    body: z.object({ title: z.string().min(3).max(200), content: z.string().min(3).max(4000), kind: z.enum(['rule', 'policy']).default('rule'), replacesMemoryId: z.uuid().optional() }),
    handler: ({ db, actor, body }) =>
      requestAction(db, actor, {
        actionType: 'ceo.change_company_policy',
        title: `${body.replacesMemoryId ? 'Change' : 'Add'} company ${body.kind}: ${body.title}`,
        summary: body.content,
        payload: body,
        risks: ['All AI agents will treat this as binding from now on.'],
      }),
  });
}
