import type { TenantDb } from '@transfinity/database';

/** Columns never included in a data export. */
const REDACTED: Record<string, string[]> = {
  users: ['password_hash', 'mfa_secret_enc', 'mfa_recovery_hashes'],
  integrations: ['config_enc'],
  memory_items: ['search'],
};

/**
 * Data export control: every row this company owns, as JSON, read through the tenant
 * connection (so row-level security guarantees nothing from another company can be included).
 */
export async function exportCompanyData(db: TenantDb): Promise<{ exportedAt: string; companyId: string; tables: Record<string, unknown[]> }> {
  const tables = await db.query<{ table_name: string }>(
    `SELECT c.relname AS table_name FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = 'company_id' AND NOT a.attisdropped
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND has_table_privilege(c.oid, 'SELECT')
     ORDER BY c.relname`,
  );
  const out: Record<string, unknown[]> = {};
  out.companies = await db.query('SELECT * FROM companies');
  for (const { table_name } of tables) {
    if (!/^[a-z_][a-z0-9_]*$/.test(table_name)) continue;
    const rows = await db.query(`SELECT * FROM ${table_name} LIMIT 100000`);
    const hide = REDACTED[table_name] ?? [];
    out[table_name] = hide.length ? rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !hide.includes(k)))) : rows;
  }
  return { exportedAt: new Date().toISOString(), companyId: db.companyId, tables: out };
}
