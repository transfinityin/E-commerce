import type pg from 'pg';
import { AppError } from '@transfinity/shared';
import { getPool } from './pool';

type Row = Record<string, any>;

/** Thin typed query surface shared by tenant and system contexts. */
export class Db {
  constructor(protected readonly client: pg.PoolClient) {}

  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.client.query(sql, params as any[]);
    return res.rows as T[];
  }
  async maybeOne<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows[0] ?? null;
  }
  async one<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T> {
    const row = await this.maybeOne<T>(sql, params);
    if (!row) throw new AppError('not_found', 'Record not found', 404);
    return row;
  }
  async exec(sql: string, params: unknown[] = []): Promise<number> {
    const res = await this.client.query(sql, params as any[]);
    return res.rowCount ?? 0;
  }
  /** Run `fn` in a SAVEPOINT so a failure inside does not poison the surrounding transaction. */
  async savepoint<T>(fn: () => Promise<T>): Promise<T> {
    const name = `sp_${Math.random().toString(36).slice(2, 10)}`;
    await this.client.query(`SAVEPOINT ${name}`);
    try {
      const out = await fn();
      await this.client.query(`RELEASE SAVEPOINT ${name}`);
      return out;
    } catch (err) {
      await this.client.query(`ROLLBACK TO SAVEPOINT ${name}`);
      throw err;
    }
  }
}

/**
 * A connection scoped to exactly one company. It runs as the `tf_tenant` role with
 * `app.company_id` set, so PostgreSQL row-level security rejects cross-tenant access
 * even if application code forgets a WHERE clause.
 */
export class TenantDb extends Db {
  constructor(
    client: pg.PoolClient,
    public readonly companyId: string,
  ) {
    super(client);
  }

  /** INSERT helper that always stamps company_id. Returns the inserted row. */
  async insert<T extends Row = Row>(table: string, values: Row): Promise<T> {
    assertIdent(table);
    const data: Row = { ...values, company_id: this.companyId };
    const cols = Object.keys(data).filter((k) => data[k] !== undefined);
    cols.forEach(assertIdent);
    const params = cols.map((c) => serialise(data[c]));
    const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`;
    return this.one<T>(sql, params);
  }

  /** UPDATE ... WHERE id = $id (RLS limits it to this company). Returns the updated row or null. */
  async update<T extends Row = Row>(table: string, id: string, values: Row): Promise<T | null> {
    assertIdent(table);
    const cols = Object.keys(values).filter((k) => values[k] !== undefined);
    if (cols.length === 0) return this.maybeOne<T>(`SELECT * FROM ${table} WHERE id = $1`, [id]);
    cols.forEach(assertIdent);
    const params = cols.map((c) => serialise(values[c]));
    const sql = `UPDATE ${table} SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')} WHERE id = $${cols.length + 1} RETURNING *`;
    return this.maybeOne<T>(sql, [...params, id]);
  }
}

function assertIdent(name: string): void {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe SQL identifier: ${name}`);
}
function serialise(v: unknown): unknown {
  if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) && !Buffer.isBuffer(v)) return JSON.stringify(v);
  // Arrays of objects are stored as jsonb; arrays of primitives map to PostgreSQL arrays.
  if (Array.isArray(v) && v.some((x) => x !== null && typeof x === 'object')) return JSON.stringify(v);
  return v;
}
/** Use for jsonb columns holding arrays of primitives (pg would otherwise send a PostgreSQL array). */
export function json(v: unknown): string {
  return JSON.stringify(v ?? null);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/** Run `fn` in a transaction that can only see `companyId`'s rows. */
export async function withTenant<T>(companyId: string, fn: (db: TenantDb) => Promise<T>): Promise<T> {
  if (!isUuid(companyId)) throw new AppError('bad_request', 'Invalid company id', 400);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE tf_tenant');
    await client.query("SELECT set_config('app.company_id', $1, true)", [companyId]);
    const out = await fn(new TenantDb(client, companyId));
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Cross-tenant access for the few system paths that legitimately need it
 * (login lookup, session lookup, job claiming, platform admin, migrations).
 * Keep usage of this function to those paths; everything else must use withTenant.
 */
export async function withSystem<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(new Db(client));
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
