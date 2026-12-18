import { EventEmitter } from 'node:events';
import type { FastifyInstance } from 'fastify';
import { listenEvents, type RealtimeEvent } from '@transfinity/database';
import { requireUser } from '@transfinity/department-kit';

/**
 * Realtime channel: PostgreSQL LISTEN/NOTIFY → Server-Sent Events.
 * Events are published inside tenant transactions (API or workers) and fan out here to the
 * browsers / desktop companions of the SAME company only.
 */
const bus = new EventEmitter();
bus.setMaxListeners(0);

export async function startEventBridge(): Promise<() => Promise<void>> {
  return listenEvents((e: RealtimeEvent) => bus.emit(`company:${e.companyId}`, e));
}

const FOUNDER_ONLY = new Set(['approval.updated']);

export function eventRoutes(app: FastifyInstance): void {
  app.get('/api/v1/events', async (req, reply) => {
    const user = requireUser(req);
    reply.hijack();
    const origin = req.headers.origin;
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...(origin ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {}),
    });
    reply.raw.write(`event: ready\ndata: {"ok":true}\n\n`);
    const onEvent = (e: RealtimeEvent) => {
      if (FOUNDER_ONLY.has(e.type) && !['founder', 'admin', 'manager'].includes(user.role)) return;
      reply.raw.write(`event: ${e.type}\ndata: ${JSON.stringify(e.data ?? {})}\n\n`);
    };
    const channel = `company:${user.companyId}`;
    bus.on(channel, onEvent);
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 25_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      bus.off(channel, onEvent);
    });
  });
}
