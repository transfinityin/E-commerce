import { z } from 'zod';
import { AppError, ROLE_SETS, badRequest } from '@transfinity/shared';
import { audit } from '@transfinity/database';
import { deleteDocument, forgetMemory, listDocuments, listMemory, readDocument, remember, searchMemory, storeDocument, type MemoryKind } from '@transfinity/company-memory';
import { idParams, type RouteKit } from '@transfinity/department-kit';

const KINDS = ['profile', 'fact', 'decision', 'rule', 'policy', 'strategy', 'outcome', 'document', 'note', 'history'] as const;

/** Company memory and document vault. Confidential (restricted) items are visible to founders and admins only. */
export function memoryRoutes(kit: RouteKit): void {
  kit.route({
    method: 'GET',
    path: '/memory',
    query: z.object({ q: z.string().max(200).optional(), kind: z.enum(KINDS).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }),
    async handler({ db, query, user }) {
      const opts = { kinds: query.kind ? [query.kind as MemoryKind] : undefined, limit: query.limit ?? 60, includeRestricted: ROLE_SETS.admins.includes(user.role) };
      return query.q ? searchMemory(db, query.q, opts) : listMemory(db, opts);
    },
  });

  kit.route({
    method: 'POST',
    path: '/memory',
    roles: ROLE_SETS.admins,
    body: z.object({
      // Rules and policies are binding on every agent, so they go through POST /ceo/policies (approval engine) instead.
      kind: z.enum(['fact', 'strategy', 'outcome', 'note', 'history']),
      title: z.string().min(2).max(300),
      content: z.string().min(2).max(20000),
      importance: z.number().int().min(1).max(5).optional(),
      confidentiality: z.enum(['normal', 'restricted']).optional(),
      tags: z.array(z.string().max(40)).max(10).optional(),
    }),
    async handler({ db, actor, body }) {
      const item = await remember(db, actor, { ...body, sourceType: 'founder' });
      await audit(db, actor, { action: 'memory.added', entityType: 'memory', entityId: item.id, summary: `Added to company memory: ${item.title}` });
      return item;
    },
  });

  kit.route({ method: 'DELETE', path: '/memory/:id', roles: ROLE_SETS.admins, params: idParams, handler: ({ db, actor, params }) => forgetMemory(db, actor, params.id) });

  kit.route({ method: 'GET', path: '/documents', handler: ({ db }) => listDocuments(db) });

  kit.route({
    method: 'POST',
    path: '/documents',
    roles: ROLE_SETS.admins,
    upload: true,
    rateLimit: 30,
    body: z.object({ category: z.enum(['business_plan', 'inventory', 'financial_statement', 'policy', 'contract', 'other']).optional() }),
    async handler({ db, actor, file, body }) {
      if (!file?.filename) throw badRequest('Attach a file to upload');
      const doc = await storeDocument(db, actor, { filename: file.filename, mimeType: file.mimeType, data: file.data, category: body.category ?? 'other' });
      const { text, ...rest } = doc;
      return {
        ...rest,
        note:
          text === null
            ? 'Stored encrypted. Text extraction is only implemented for text formats (TXT, MD, CSV, JSON, HTML); this file is kept in the vault but is not searchable by the AI.'
            : 'Stored encrypted and indexed into company memory.',
      };
    },
  });

  kit.route({
    method: 'GET',
    path: '/documents/:id/download',
    params: idParams,
    async handler({ db, params, reply, actor }) {
      const { doc, data } = await readDocument(db, params.id);
      await audit(db, actor, { action: 'document.downloaded', entityType: 'document', entityId: doc.id, summary: `Downloaded ${doc.filename}` });
      reply
        .header('Content-Type', 'application/octet-stream')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', `attachment; filename="${encodeURIComponent(doc.filename)}"`)
        .send(data);
      return undefined;
    },
  });

  kit.route({
    method: 'DELETE',
    path: '/documents/:id',
    roles: ROLE_SETS.admins,
    params: idParams,
    async handler({ db, actor, params }) {
      await deleteDocument(db, actor, params.id);
      return { ok: true };
    },
  });

  // Convenience guard so the web app can explain why a rule cannot be added directly.
  kit.route({
    method: 'POST',
    path: '/memory/rules',
    handler: async () => {
      throw new AppError('use_policy_endpoint', 'Rules and policies are binding and must be added through POST /api/v1/ceo/policies (Founder approval).', 400);
    },
  });
}
