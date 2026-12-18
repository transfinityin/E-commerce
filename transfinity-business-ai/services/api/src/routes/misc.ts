import { z } from 'zod';
import { ROLE_SETS, badRequest } from '@transfinity/shared';
import { activeChannelProviders, INTEGRATIONS, serverIntegrationStatus, sttConfigured, transcribeAudio } from '@transfinity/integrations';
import { configuredProviderId } from '@transfinity/ai-core';
import { idParams, type RouteKit } from '@transfinity/department-kit';

/** Which notifications a user may see: their own, plus the audiences their role belongs to. */
const AUDIENCE_SQL = `(
  user_id = $1
  OR (user_id IS NULL AND (
       audience = 'all'
    OR (audience = 'managers' AND $2 IN ('founder', 'admin', 'manager'))
    OR (audience = 'founders' AND $2 = 'founder')
  ))
)`;

export function miscRoutes(kit: RouteKit): void {
  // ---------------- notifications ----------------
  kit.route({
    method: 'GET',
    path: '/notifications',
    roles: ROLE_SETS.everyone,
    query: z.object({ unread: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }),
    async handler({ db, user, query }) {
      const items = await db.query(
        `SELECT id, kind, severity, title, body, link, data, read_at, created_at FROM notifications
         WHERE ${AUDIENCE_SQL} AND ($3::boolean IS NOT TRUE OR read_at IS NULL) ORDER BY created_at DESC LIMIT $4`,
        [user.id, user.role, query.unread === 'true', query.limit ?? 50],
      );
      const unread = await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE ${AUDIENCE_SQL} AND read_at IS NULL`, [user.id, user.role]);
      return { items, unread: unread.n };
    },
  });
  kit.route({
    method: 'POST',
    path: '/notifications/:id/read',
    roles: ROLE_SETS.everyone,
    params: idParams,
    async handler({ db, user, params }) {
      await db.exec(`UPDATE notifications SET read_at = now() WHERE id = $3 AND read_at IS NULL AND ${AUDIENCE_SQL}`, [user.id, user.role, params.id]);
      return { ok: true };
    },
  });
  kit.route({
    method: 'POST',
    path: '/notifications/read-all',
    roles: ROLE_SETS.everyone,
    async handler({ db, user }) {
      await db.exec(`UPDATE notifications SET read_at = now() WHERE read_at IS NULL AND ${AUDIENCE_SQL}`, [user.id, user.role]);
      return { ok: true };
    },
  });

  // ---------------- integrations (honest status; no secrets are ever returned) ----------------
  kit.route({
    method: 'GET',
    path: '/integrations',
    async handler({ db }) {
      const server = serverIntegrationStatus();
      const company = await db.query<any>('SELECT provider, status, scopes, connected_at, last_error FROM integrations');
      return {
        channels: activeChannelProviders(),
        aiProvider: configuredProviderId(),
        items: INTEGRATIONS.map((i) => ({
          ...i,
          active: i.configuredBy === 'server' ? Boolean(server[i.id]) : company.some((c) => c.provider === i.id && c.status === 'connected') || (i.implementation === 'working' && Boolean(server[i.id])),
          company: company.find((c) => c.provider === i.id) ?? null,
        })),
      };
    },
  });

  // ---------------- voice: transcription for clients without built-in speech recognition ----------------
  kit.route({
    method: 'GET',
    path: '/voice/capabilities',
    roles: ROLE_SETS.everyone,
    handler: async () => ({
      serverTranscription: sttConfigured(),
      browser: 'The web assistant uses the browser Web Speech API (Chrome / Edge). Firefox does not support speech recognition.',
      languages: [
        { code: 'en-IN', label: 'English' },
        { code: 'ta-IN', label: 'தமிழ் (Tamil)' },
      ],
    }),
  });
  kit.route({
    method: 'POST',
    path: '/voice/transcribe',
    upload: true,
    rateLimit: 20,
    body: z.object({ language: z.enum(['en', 'ta']).optional() }),
    async handler({ file, body }) {
      if (!file?.data?.length) throw badRequest('Attach an audio recording');
      return transcribeAudio(file.data, file.mimeType || 'audio/webm', body.language);
    },
  });
}
