import pg from 'pg';
import type { Db, TenantDb } from './db';
import { databaseUrl } from './pool';

export const EVENT_CHANNEL = 'tf_events';

export interface RealtimeEvent {
  companyId: string;
  type: string;
  data?: Record<string, unknown>;
}

/** Publish a realtime event (delivered to browsers/desktop over SSE). Sent on COMMIT. */
export async function publishEvent(db: Db, event: RealtimeEvent): Promise<void> {
  const payload = JSON.stringify(event);
  if (payload.length > 7500) return; // NOTIFY payload limit is 8000 bytes; events are small pointers by design
  await db.exec('SELECT pg_notify($1, $2)', [EVENT_CHANNEL, payload]);
}

export interface NotificationInput {
  kind: string;
  title: string;
  body?: string;
  severity?: 'info' | 'success' | 'warning' | 'critical';
  link?: string;
  audience?: 'founders' | 'managers' | 'user' | 'all';
  userId?: string;
  data?: Record<string, unknown>;
}

/** Store an in-app notification and push it over the realtime channel. */
export async function notify(db: TenantDb, n: NotificationInput): Promise<string> {
  const row = await db.one<{ id: string }>(
    `INSERT INTO notifications (company_id, user_id, audience, kind, severity, title, body, link, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      db.companyId,
      n.userId ?? null,
      n.userId ? 'user' : (n.audience ?? 'founders'),
      n.kind,
      n.severity ?? 'info',
      n.title,
      n.body ?? '',
      n.link ?? null,
      JSON.stringify(n.data ?? {}),
    ],
  );
  await publishEvent(db, { companyId: db.companyId, type: 'notification', data: { id: row.id, kind: n.kind, title: n.title, severity: n.severity ?? 'info' } });
  return row.id;
}

/** Dedicated LISTEN connection; calls `onEvent` for each published event. Returns a stop function. */
export async function listenEvents(onEvent: (e: RealtimeEvent) => void): Promise<() => Promise<void>> {
  let stopped = false;
  let client: pg.Client | undefined;
  const connect = async () => {
    client = new pg.Client({ connectionString: databaseUrl() });
    client.on('notification', (msg) => {
      if (!msg.payload) return;
      try {
        onEvent(JSON.parse(msg.payload) as RealtimeEvent);
      } catch {
        /* ignore malformed payloads */
      }
    });
    client.on('error', () => {
      if (!stopped) setTimeout(() => connect().catch(() => undefined), 2000);
    });
    await client.connect();
    await client.query(`LISTEN ${EVENT_CHANNEL}`);
  };
  await connect();
  return async () => {
    stopped = true;
    await client?.end().catch(() => undefined);
  };
}
