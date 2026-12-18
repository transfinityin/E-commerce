import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { badRequest, notFound, sha256Hex, type Actor, type Approval, actorId } from '@transfinity/shared';
import { audit, REPO_ROOT, type TenantDb } from '@transfinity/database';
import { decryptBuffer, encryptBuffer } from '@transfinity/auth';

/**
 * COMPANY MEMORY
 * Each company has its own private memory: profile facts, Founder rules, decisions,
 * strategies, outcomes and document excerpts. Rows live in `memory_items` behind
 * row-level security; uploaded files are encrypted with a per-company key.
 * Retrieval is PostgreSQL full-text search (no external vector service required).
 */

export type MemoryKind = 'profile' | 'fact' | 'decision' | 'rule' | 'policy' | 'strategy' | 'outcome' | 'document' | 'note' | 'history';

export interface MemoryItem {
  id: string;
  kind: MemoryKind;
  title: string;
  content: string;
  sourceType: string;
  sourceRef: string | null;
  department: string | null;
  importance: number;
  confidentiality: 'normal' | 'restricted';
  tags: string[];
  createdAt: string;
  rank?: number;
}

function mapItem(r: any): MemoryItem {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    content: r.content,
    sourceType: r.source_type,
    sourceRef: r.source_ref,
    department: r.department,
    importance: r.importance,
    confidentiality: r.confidentiality,
    tags: r.tags ?? [],
    createdAt: new Date(r.created_at).toISOString(),
    rank: r.rank,
  };
}

export interface RememberInput {
  kind: MemoryKind;
  title: string;
  content: string;
  sourceType?: 'founder' | 'onboarding' | 'approval' | 'document' | 'agent' | 'system' | 'research';
  sourceRef?: string;
  department?: string;
  importance?: number;
  confidentiality?: 'normal' | 'restricted';
  tags?: string[];
}

export async function remember(db: TenantDb, actor: Actor, input: RememberInput): Promise<MemoryItem> {
  if (!input.title.trim() || !input.content.trim()) throw badRequest('Memory needs a title and content');
  const row = await db.one(
    `INSERT INTO memory_items (company_id, kind, title, content, source_type, source_ref, department, importance, confidentiality, tags, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [
      db.companyId,
      input.kind,
      input.title.trim().slice(0, 300),
      input.content.trim().slice(0, 20000),
      input.sourceType ?? (actor.kind === 'user' ? 'founder' : actor.kind === 'agent' ? 'agent' : 'system'),
      input.sourceRef ?? null,
      input.department ?? null,
      input.importance ?? 3,
      input.confidentiality ?? 'normal',
      input.tags ?? [],
      actorId(actor),
    ],
  );
  return mapItem(row);
}

/** Upsert a single-valued fact (e.g. a profile answer): the previous version is superseded, not deleted. */
export async function rememberFact(db: TenantDb, actor: Actor, key: string, input: RememberInput): Promise<MemoryItem> {
  const tag = `key:${key}`;
  const item = await remember(db, actor, { ...input, tags: [...(input.tags ?? []), tag] });
  await db.exec('UPDATE memory_items SET is_active = false, superseded_by = $1 WHERE $2 = ANY(tags) AND id <> $1 AND is_active', [item.id, tag]);
  return item;
}

export interface SearchOptions {
  kinds?: MemoryKind[];
  limit?: number;
  /** Restricted items (e.g. confidential Founder rules) are only returned when explicitly allowed. */
  includeRestricted?: boolean;
}

export async function searchMemory(db: TenantDb, query: string, opts: SearchOptions = {}): Promise<MemoryItem[]> {
  const terms = (query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).slice(0, 12);
  const limit = Math.min(opts.limit ?? 8, 50);
  if (terms.length === 0) return listMemory(db, { kinds: opts.kinds, limit, includeRestricted: opts.includeRestricted });
  const tsquery = terms.map((t) => `${t.replace(/'/g, '')}:*`).join(' | ');
  const rows = await db.query(
    `SELECT *, ts_rank(search, to_tsquery('simple', $1)) + importance * 0.02 AS rank
     FROM memory_items
     WHERE is_active AND search @@ to_tsquery('simple', $1)
       AND ($2::text[] IS NULL OR kind = ANY($2)) AND ($3 OR confidentiality = 'normal')
     ORDER BY rank DESC, created_at DESC LIMIT $4`,
    [tsquery, opts.kinds ?? null, opts.includeRestricted ?? false, limit],
  );
  return rows.map(mapItem);
}

export async function listMemory(db: TenantDb, opts: SearchOptions & { kinds?: MemoryKind[] } = {}): Promise<MemoryItem[]> {
  const rows = await db.query(
    `SELECT * FROM memory_items
     WHERE is_active AND ($1::text[] IS NULL OR kind = ANY($1)) AND ($2 OR confidentiality = 'normal')
     ORDER BY importance DESC, created_at DESC LIMIT $3`,
    [opts.kinds ?? null, opts.includeRestricted ?? false, Math.min(opts.limit ?? 50, 500)],
  );
  return rows.map(mapItem);
}

export async function forgetMemory(db: TenantDb, actor: Actor, id: string): Promise<void> {
  const row = await db.maybeOne<{ title: string }>('UPDATE memory_items SET is_active = false WHERE id = $1 AND is_active RETURNING title', [id]);
  if (!row) throw notFound('Memory item');
  await audit(db, actor, { action: 'memory.forgotten', entityType: 'memory', entityId: id, summary: `Removed from company memory: ${row.title}` });
}

/** Founder rules and policies the AI must always respect — injected into every agent run. */
export async function getStandingRules(db: TenantDb): Promise<MemoryItem[]> {
  return listMemory(db, { kinds: ['rule', 'policy'], limit: 40, includeRestricted: true });
}

// ----------------------------- profile -----------------------------

export async function getProfile(db: TenantDb): Promise<Record<string, any>> {
  const row = await db.maybeOne<{ data: Record<string, any> }>('SELECT data FROM company_profiles WHERE company_id = $1', [db.companyId]);
  return row?.data ?? {};
}

export async function updateProfile(db: TenantDb, patch: Record<string, unknown>): Promise<Record<string, any>> {
  const row = await db.one<{ data: Record<string, any> }>(
    `INSERT INTO company_profiles (company_id, data) VALUES ($1, $2)
     ON CONFLICT (company_id) DO UPDATE SET data = company_profiles.data || EXCLUDED.data, updated_at = now() RETURNING data`,
    [db.companyId, JSON.stringify(patch)],
  );
  return row.data;
}

// ----------------------------- approvals → memory -----------------------------

/** Authorised decisions become part of company history so the AI CEO remembers what was approved or refused. */
export async function recordApprovalInMemory(db: TenantDb, approval: Approval, event: 'approved' | 'rejected' | 'executed' | 'failed'): Promise<void> {
  if (event === 'approved' && approval.origin !== 'ai_proposal' && approval.origin !== 'user_request') return;
  if (event === 'failed') return;
  const verb = event === 'approved' ? 'approved' : event === 'rejected' ? 'REJECTED' : 'executed';
  await remember(db, { kind: 'system', name: 'approval-engine' }, {
    kind: event === 'executed' ? 'history' : 'decision',
    title: `Founder ${verb}: ${approval.title}`,
    content: `${approval.summary}${approval.decisionNote ? `\nFounder note: ${approval.decisionNote}` : ''}\nAction: ${approval.actionType}. Decision recorded ${approval.decidedAt ?? ''}.`,
    sourceType: 'approval',
    sourceRef: approval.id,
    department: approval.department,
    importance: event === 'rejected' ? 4 : 3,
    tags: ['approval', approval.actionType, event],
  });
}

// ----------------------------- documents -----------------------------

export function storageRoot(): string {
  return path.resolve(process.env.STORAGE_DIR ?? path.join(REPO_ROOT, 'storage'));
}

const TEXT_TYPES = /^(text\/|application\/(json|csv|xml))/;
const TEXT_EXT = /\.(txt|md|csv|json|tsv|log|xml|html?)$/i;
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB ?? 15) * 1024 * 1024;
const BLOCKED_EXT = /\.(exe|bat|cmd|com|scr|msi|ps1|vbs|js|jar|sh|dll)$/i;

export interface StoredDocument {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  category: string;
  textStatus: string;
  textChars: number;
  createdAt: string;
}

function mapDoc(r: any): StoredDocument {
  return {
    id: r.id,
    filename: r.filename,
    mimeType: r.mime_type,
    sizeBytes: r.size_bytes,
    category: r.category,
    textStatus: r.text_status,
    textChars: r.text_chars,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export interface DocumentUpload {
  filename: string;
  mimeType: string;
  data: Buffer;
  category?: string;
  ownerType?: string;
  ownerId?: string;
  /** When false the text is not added to AI memory (e.g. candidate resumes are indexed by HR only). */
  indexInMemory?: boolean;
}

/** Store an uploaded file encrypted at rest and (for text formats) index its content into company memory. */
export async function storeDocument(db: TenantDb, actor: Actor, upload: DocumentUpload): Promise<StoredDocument & { text: string | null }> {
  if (upload.data.length === 0) throw badRequest('The file is empty');
  if (upload.data.length > MAX_UPLOAD_BYTES) throw badRequest(`File is too large (limit ${MAX_UPLOAD_BYTES / 1024 / 1024} MB)`);
  const filename = path.basename(upload.filename).replace(/[^\w.\- ()]/g, '_').slice(0, 180) || 'upload';
  if (BLOCKED_EXT.test(filename)) throw badRequest('This file type is not allowed');

  const key = `${db.companyId}/${randomUUID()}.bin`;
  const full = path.join(storageRoot(), key);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, encryptBuffer(db.companyId, upload.data));

  const isText = TEXT_TYPES.test(upload.mimeType) || TEXT_EXT.test(filename);
  let text: string | null = null;
  if (isText) text = upload.data.toString('utf8').replace(/\u0000/g, '');

  const row = await db.one(
    `INSERT INTO documents (company_id, filename, mime_type, size_bytes, sha256, storage_key, category, text_status, text_chars, owner_type, owner_id, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [
      db.companyId,
      filename,
      upload.mimeType || 'application/octet-stream',
      upload.data.length,
      sha256Hex(upload.data),
      key,
      upload.category ?? 'other',
      text !== null ? 'extracted' : 'unsupported',
      text?.length ?? 0,
      upload.ownerType ?? null,
      upload.ownerId ?? null,
      actorId(actor),
    ],
  );

  if (text !== null && upload.indexInMemory !== false) {
    const chunks = chunkText(text, 1800).slice(0, 40);
    for (let i = 0; i < chunks.length; i++) {
      await remember(db, actor, {
        kind: 'document',
        title: chunks.length > 1 ? `${filename} (part ${i + 1}/${chunks.length})` : filename,
        content: chunks[i],
        sourceType: 'document',
        sourceRef: row.id,
        tags: ['document', upload.category ?? 'other'],
      });
    }
  }
  await audit(db, actor, { action: 'document.uploaded', entityType: 'document', entityId: row.id, summary: `Uploaded ${filename} (${upload.category ?? 'other'})`, data: { size: upload.data.length, sha256: row.sha256 } });
  return { ...mapDoc(row), text };
}

export async function listDocuments(db: TenantDb, filter: { ownerType?: string; ownerId?: string } = {}): Promise<StoredDocument[]> {
  const rows = await db.query(
    `SELECT * FROM documents WHERE ($1::text IS NULL AND owner_type IS NULL OR owner_type = $1) AND ($2::text IS NULL OR owner_id = $2) ORDER BY created_at DESC LIMIT 500`,
    [filter.ownerType ?? null, filter.ownerId ?? null],
  );
  return rows.map(mapDoc);
}

export async function readDocument(db: TenantDb, id: string): Promise<{ doc: StoredDocument; data: Buffer }> {
  const row = await db.maybeOne<any>('SELECT * FROM documents WHERE id = $1', [id]);
  if (!row) throw notFound('Document');
  // The storage key always starts with the owning company id; RLS already guarantees the row is ours.
  if (!String(row.storage_key).startsWith(`${db.companyId}/`)) throw notFound('Document');
  const blob = await readFile(path.join(storageRoot(), row.storage_key));
  return { doc: mapDoc(row), data: decryptBuffer(db.companyId, blob) };
}

export async function deleteDocument(db: TenantDb, actor: Actor, id: string): Promise<void> {
  const row = await db.maybeOne<any>('DELETE FROM documents WHERE id = $1 RETURNING *', [id]);
  if (!row) throw notFound('Document');
  await db.exec("UPDATE memory_items SET is_active = false WHERE source_type = 'document' AND source_ref = $1", [id]);
  await unlink(path.join(storageRoot(), row.storage_key)).catch(() => undefined);
  await audit(db, actor, { action: 'document.deleted', entityType: 'document', entityId: id, summary: `Deleted ${row.filename}` });
}

export function chunkText(text: string, size: number): string[] {
  const paras = text.split(/\n{2,}/);
  const chunks: string[] = [];
  let cur = '';
  for (const p of paras) {
    if ((cur + '\n\n' + p).length > size && cur) {
      chunks.push(cur.trim());
      cur = '';
    }
    if (p.length > size) {
      for (let i = 0; i < p.length; i += size) chunks.push(p.slice(i, i + size).trim());
    } else cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks.filter(Boolean);
}
