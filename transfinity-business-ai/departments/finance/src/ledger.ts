import { addDays, badRequest, conflict, endOfMonth, notFound, round2, sha256Hex, startOfMonth, parseCsv, type EvidenceRef } from '@transfinity/shared';
import type { TenantDb } from '@transfinity/database';

/**
 * LEDGER — the single source of financial truth for a company.
 *   amount      total including tax (the cash that moved); negative only for refunds (income reversal)
 *   tax_amount  tax contained in amount
 *   verified    true = recorded fact, false = provisional (not counted in reports until verified)
 */
export type TxnType = 'income' | 'expense';
export type PnlClass = 'operating' | 'direct' | 'non_pnl';
export const PNL_CLASSES = ['operating', 'direct', 'non_pnl'] as const;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface PostInput {
  type: TxnType;
  date: string;
  amount: number;
  taxAmount?: number;
  category?: string;
  pnlClass?: PnlClass;
  description?: string;
  counterparty?: string | null;
  paymentMethod?: string | null;
  accountId?: string | null;
  sourceType?: string;
  sourceId?: string | null;
  verified?: boolean;
  createdBy?: string | null;
}

export const cleanCategory = (c?: string | null): string => (c ?? '').trim().replace(/\s+/g, ' ').slice(0, 80) || 'Uncategorised';

export async function assertAccount(db: TenantDb, accountId?: string | null): Promise<void> {
  if (!accountId) return;
  const row = await db.maybeOne('SELECT 1 FROM fin_accounts WHERE id = $1', [accountId]);
  if (!row) throw notFound('Account');
}

/** Post one ledger entry. When sourceId is given the call is idempotent per (sourceType, sourceId). */
export async function postTransaction(db: TenantDb, input: PostInput): Promise<{ transaction: any; duplicate: boolean }> {
  if (!DATE_RE.test(input.date) || Number.isNaN(Date.parse(`${input.date}T00:00:00Z`))) throw badRequest('Transaction date must be YYYY-MM-DD');
  const amount = round2(input.amount);
  const tax = round2(input.taxAmount ?? 0);
  if (!amount) throw badRequest('Amount must not be zero');
  if (Math.abs(tax) > Math.abs(amount) || (tax !== 0 && Math.sign(tax) !== Math.sign(amount))) throw badRequest('Tax amount cannot exceed the transaction amount');
  await assertAccount(db, input.accountId);
  const sourceType = (input.sourceType ?? 'manual').slice(0, 60);
  const row = await db.maybeOne(
    `INSERT INTO fin_transactions (company_id, type, txn_date, amount, tax_amount, category, pnl_class, description, counterparty, payment_method,
        account_id, source_type, source_id, verified, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (company_id, source_type, source_id) WHERE source_id IS NOT NULL DO NOTHING
     RETURNING *`,
    [
      db.companyId,
      input.type,
      input.date,
      amount,
      tax,
      cleanCategory(input.category),
      input.pnlClass ?? 'operating',
      (input.description ?? '').slice(0, 500),
      input.counterparty?.slice(0, 200) || null,
      input.paymentMethod?.slice(0, 40) || null,
      input.accountId ?? null,
      sourceType,
      input.sourceId ? String(input.sourceId).slice(0, 120) : null,
      input.verified ?? true,
      input.createdBy ?? null,
    ],
  );
  if (row) return { transaction: row, duplicate: false };
  const existing = await db.one('SELECT * FROM fin_transactions WHERE source_type = $1 AND source_id = $2', [sourceType, String(input.sourceId)]);
  return { transaction: existing, duplicate: true };
}

export interface TxnFilter {
  type?: TxnType;
  from?: string;
  to?: string;
  category?: string;
  status?: 'posted' | 'void';
  verified?: boolean;
  sourceType?: string;
  q?: string;
  limit?: number;
}

export async function listTransactions(db: TenantDb, f: TxnFilter = {}): Promise<any[]> {
  return db.query(
    `SELECT t.id, t.type, t.txn_date, t.amount, t.tax_amount, t.category, t.pnl_class, t.description, t.counterparty, t.payment_method,
            t.account_id, a.name AS account_name, t.source_type, t.source_id, t.verified, t.status, t.void_reason, t.created_at
     FROM fin_transactions t LEFT JOIN fin_accounts a ON a.id = t.account_id
     WHERE ($1::text IS NULL OR t.type = $1)
       AND ($2::date IS NULL OR t.txn_date >= $2::date) AND ($3::date IS NULL OR t.txn_date <= $3::date)
       AND ($4::text IS NULL OR lower(t.category) = lower($4))
       AND ($5::text IS NULL OR t.status = $5)
       AND ($6::boolean IS NULL OR t.verified = $6)
       AND ($7::text IS NULL OR t.source_type = $7)
       AND ($8::text IS NULL OR t.description ILIKE '%' || $8 || '%' OR t.counterparty ILIKE '%' || $8 || '%' OR t.category ILIKE '%' || $8 || '%')
     ORDER BY t.txn_date DESC, t.created_at DESC LIMIT $9`,
    [f.type ?? null, f.from ?? null, f.to ?? null, f.category ?? null, f.status ?? null, f.verified ?? null, f.sourceType ?? null, f.q?.trim() || null, Math.min(f.limit ?? 200, 1000)],
  );
}

export async function getTransaction(db: TenantDb, id: string): Promise<any> {
  const row = await db.maybeOne(
    'SELECT t.*, a.name AS account_name FROM fin_transactions t LEFT JOIN fin_accounts a ON a.id = t.account_id WHERE t.id = $1',
    [id],
  );
  if (!row) throw notFound('Transaction');
  return row;
}

/** Entries created by another record (invoice, payment, refund, another department) are changed through that record. */
const HUMAN_SOURCES = ['manual', 'csv_import', 'assistant'];

export async function updateTransaction(db: TenantDb, id: string, patch: Partial<PostInput>): Promise<{ before: any; after: any }> {
  const before = await getTransaction(db, id);
  if (before.status === 'void') throw conflict('A voided transaction cannot be edited');
  if (!HUMAN_SOURCES.includes(before.source_type)) throw conflict(`This entry was posted from "${before.source_type}" and must be changed through that record`);
  const amount = patch.amount !== undefined ? round2(patch.amount) : before.amount;
  const tax = patch.taxAmount !== undefined ? round2(patch.taxAmount) : before.tax_amount;
  if (!(amount > 0)) throw badRequest('Amount must be greater than zero');
  if (tax < 0 || tax > amount) throw badRequest('Tax amount cannot exceed the transaction amount');
  if (patch.date !== undefined && !DATE_RE.test(patch.date)) throw badRequest('Transaction date must be YYYY-MM-DD');
  if (patch.accountId) await assertAccount(db, patch.accountId);
  const after = await db.update('fin_transactions', id, {
    type: patch.type,
    txn_date: patch.date,
    amount,
    tax_amount: tax,
    category: patch.category !== undefined ? cleanCategory(patch.category) : undefined,
    pnl_class: patch.pnlClass,
    description: patch.description?.slice(0, 500),
    counterparty: patch.counterparty === undefined ? undefined : patch.counterparty?.slice(0, 200) || null,
    payment_method: patch.paymentMethod === undefined ? undefined : patch.paymentMethod?.slice(0, 40) || null,
    account_id: patch.accountId === undefined ? undefined : patch.accountId,
  });
  return { before, after };
}

/** Voiding keeps the row (and its history) but removes it from every report. */
export async function voidTransaction(db: TenantDb, id: string, userId: string | null, reason: string): Promise<any> {
  const row = await getTransaction(db, id);
  if (row.status === 'void') throw conflict('This transaction is already void');
  return db.one("UPDATE fin_transactions SET status = 'void', void_reason = $2, voided_by = $3, voided_at = now() WHERE id = $1 RETURNING *", [id, reason.slice(0, 300), userId]);
}

export async function verifyTransaction(db: TenantDb, id: string): Promise<any> {
  const row = await getTransaction(db, id);
  if (row.status === 'void') throw conflict('A voided transaction cannot be verified');
  if (['payment', 'refund'].includes(row.source_type) && !row.verified) throw conflict('Confirm the payment or refund with its bank reference instead');
  return db.one('UPDATE fin_transactions SET verified = true WHERE id = $1 RETURNING *', [id]);
}

// ------------------------------------------------------------ accounts & cash ------------------------------------------------------------

export async function listAccounts(db: TenantDb): Promise<any[]> {
  return db.query(
    `SELECT a.id, a.name, a.type, a.opening_balance, a.opening_date, a.archived, a.notes,
            COALESCE(m.net, 0) AS movement, a.opening_balance + COALESCE(m.net, 0) AS balance, a.created_at
     FROM fin_accounts a
     LEFT JOIN LATERAL (
       SELECT sum(CASE WHEN t.type = 'income' THEN t.amount ELSE -t.amount END) AS net
       FROM fin_transactions t
       WHERE t.account_id = a.id AND t.status = 'posted' AND t.verified AND (a.opening_date IS NULL OR t.txn_date >= a.opening_date)
     ) m ON true
     ORDER BY a.archived, a.name`,
  );
}

export interface CashPosition {
  known: boolean;
  cashBalance: number | null;
  accounts: { id: string; name: string; type: string; balance: number }[];
  /** Verified ledger movement that is not assigned to any account (counted in the total). */
  unassignedMovement: number;
  /** Approved payments/refunds that a person still has to pay from the bank and confirm. */
  committedOutflow: number;
  asOf: string;
  dataGaps: string[];
  evidence: EvidenceRef[];
}

/** Cash balance = opening balances + verified ledger movements. Unknown until at least one account with an opening balance exists. */
export async function cashPosition(db: TenantDb, today: string): Promise<CashPosition> {
  const accounts = (await listAccounts(db)).filter((a) => !a.archived);
  const extra = await db.one<any>(
    `SELECT COALESCE((SELECT sum(CASE WHEN t.type = 'income' THEN t.amount ELSE -t.amount END) FROM fin_transactions t
                      WHERE t.account_id IS NULL AND t.status = 'posted' AND t.verified
                        AND t.txn_date >= COALESCE((SELECT CASE WHEN bool_or(opening_date IS NULL) THEN NULL ELSE min(opening_date) END FROM fin_accounts WHERE NOT archived), '-infinity'::date)), 0) AS unassigned,
            COALESCE((SELECT sum(amount) FROM fin_payments WHERE status = 'approved'), 0)
          + COALESCE((SELECT sum(amount) FROM fin_refunds WHERE status = 'approved'), 0) AS committed`,
  );
  const known = accounts.length > 0;
  const dataGaps: string[] = [];
  if (!known) dataGaps.push('No cash or bank account with an opening balance is recorded, so the cash balance is unknown. Add accounts in Finance → Accounts.');
  const total = round2(accounts.reduce((s, a) => s + a.balance, 0) + extra.unassigned);
  return {
    known,
    cashBalance: known ? total : null,
    accounts: accounts.map((a) => ({ id: a.id, name: a.name, type: a.type, balance: round2(a.balance) })),
    unassignedMovement: round2(extra.unassigned),
    committedOutflow: round2(extra.committed),
    asOf: today,
    dataGaps,
    evidence: [{ kind: 'record', label: `Account opening balances and verified ledger movements as of ${today}`, ref: 'fin_accounts+fin_transactions', verified: true }],
  };
}

// ------------------------------------------------------------ CSV import ------------------------------------------------------------

function parseDate(raw: string): string | null {
  const s = raw.trim();
  if (DATE_RE.test(s)) return Number.isNaN(Date.parse(`${s}T00:00:00Z`)) ? null : s;
  const m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/); // DD/MM/YYYY
  if (!m) return null;
  const iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}
function parseAmount(raw: string): number | null {
  const s = raw.replace(/[₹$€£,\s]|rs\.?|inr/gi, '');
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}
const TYPE_WORDS: Record<string, TxnType> = { income: 'income', in: 'income', credit: 'income', cr: 'income', sale: 'income', revenue: 'income', expense: 'expense', out: 'expense', debit: 'expense', dr: 'expense', purchase: 'expense', cost: 'expense' };

export interface ImportResult {
  rows: number;
  imported: number;
  duplicates: number;
  errors: { row: number; error: string }[];
}

/**
 * Import ledger rows from CSV. Required columns: date, amount and either `type` or a signed amount.
 * Optional: tax_amount, category, description, counterparty, payment_method, account, pnl_class.
 * Re-uploading the same file does not create duplicates (rows are keyed by file hash + row number).
 */
export async function importTransactionsCsv(db: TenantDb, text: string, userId: string | null): Promise<ImportResult> {
  const rows = parseCsv(text);
  if (rows.length === 0) throw badRequest('The CSV file has no data rows. Expected a header row with at least: date, type, amount.');
  if (rows.length > 5000) throw badRequest('A single import is limited to 5000 rows. Split the file and upload it in parts.');
  if (!('date' in rows[0]) || !('amount' in rows[0])) throw badRequest('The CSV must have "date" and "amount" columns (plus "type": income or expense).');
  const fileKey = sha256Hex(text).slice(0, 20);
  const accounts = new Map((await db.query<{ id: string; name: string }>('SELECT id, name FROM fin_accounts')).map((a) => [a.name.toLowerCase(), a.id]));
  const result: ImportResult = { rows: rows.length, imported: 0, duplicates: 0, errors: [] };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const line = i + 2; // header is line 1
    const date = parseDate(r.date ?? '');
    const amount = parseAmount(r.amount ?? '');
    const typeWord = (r.type ?? '').toLowerCase();
    const type: TxnType | undefined = TYPE_WORDS[typeWord] ?? (!typeWord && amount !== null ? (amount < 0 ? 'expense' : 'income') : undefined);
    const tax = r.tax_amount || r.tax ? parseAmount(r.tax_amount || r.tax) : 0;
    const pnl = (r.pnl_class ?? '').toLowerCase();
    const accountName = (r.account ?? '').toLowerCase();
    let error: string | null = null;
    if (!date) error = `invalid date "${r.date ?? ''}" (use YYYY-MM-DD or DD/MM/YYYY)`;
    else if (amount === null || amount === 0) error = `invalid amount "${r.amount ?? ''}"`;
    else if (!type) error = `invalid type "${r.type ?? ''}" (use income or expense)`;
    else if (tax === null || tax < 0 || tax > Math.abs(amount)) error = `invalid tax amount "${r.tax_amount || r.tax}"`;
    else if (pnl && !(PNL_CLASSES as readonly string[]).includes(pnl)) error = `invalid pnl_class "${r.pnl_class}"`;
    else if (accountName && !accounts.has(accountName)) error = `unknown account "${r.account}" (add it in Finance → Accounts first)`;
    if (error) {
      result.errors.push({ row: line, error });
      continue;
    }
    const posted = await postTransaction(db, {
      type: type!,
      date: date!,
      amount: Math.abs(amount!),
      taxAmount: tax ?? 0,
      category: r.category,
      pnlClass: (pnl || 'operating') as PnlClass,
      description: r.description || r.narration || r.particulars || '',
      counterparty: r.counterparty || r.party || r.vendor || r.customer || null,
      paymentMethod: r.payment_method || r.method || null,
      accountId: accountName ? accounts.get(accountName) : null,
      sourceType: 'csv_import',
      sourceId: `${fileKey}:${line}`,
      createdBy: userId,
    });
    if (posted.duplicate) result.duplicates++;
    else result.imported++;
  }
  return result;
}

// ------------------------------------------------------------ periods ------------------------------------------------------------

export const PERIODS = ['today', 'yesterday', 'this_week', 'this_month', 'last_month', 'this_year', 'last_year'] as const;
export type PeriodName = (typeof PERIODS)[number];

export interface DateRange {
  from: string;
  to: string;
  label: string;
}

export function resolvePeriod(today: string, opts: { period?: PeriodName; from?: string; to?: string } = {}): DateRange {
  if (opts.from || opts.to) {
    const from = opts.from ?? startOfMonth(opts.to!);
    const to = opts.to ?? today;
    if (from > to) throw badRequest('"from" must not be after "to"');
    return { from, to, label: `${from} to ${to}` };
  }
  const year = today.slice(0, 4);
  switch (opts.period ?? 'this_month') {
    case 'today':
      return { from: today, to: today, label: `today (${today})` };
    case 'yesterday': {
      const y = addDays(today, -1);
      return { from: y, to: y, label: `yesterday (${y})` };
    }
    case 'this_week': {
      const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
      return { from: addDays(today, -dow), to: today, label: `this week (${addDays(today, -dow)} to ${today})` };
    }
    case 'last_month': {
      const end = addDays(startOfMonth(today), -1);
      return { from: startOfMonth(end), to: end, label: `last month (${end.slice(0, 7)})` };
    }
    case 'this_year':
      return { from: `${year}-01-01`, to: today, label: `this year (${year}, to ${today})` };
    case 'last_year':
      return { from: `${Number(year) - 1}-01-01`, to: `${Number(year) - 1}-12-31`, label: `last year (${Number(year) - 1})` };
    default:
      return { from: startOfMonth(today), to: today, label: `this month (${today.slice(0, 7)}, to ${today})` };
  }
}

/** The same number of days at the start of the previous month (1–17 Dec is compared with 1–17 Nov). */
export function previousComparablePeriod(range: DateRange): DateRange {
  const prevEnd = addDays(startOfMonth(range.from), -1);
  const prevStart = startOfMonth(prevEnd);
  const isMonthToDate = range.from === startOfMonth(range.from) && range.from.slice(0, 7) === range.to.slice(0, 7);
  if (isMonthToDate) {
    const wholeMonth = range.to === endOfMonth(range.to);
    const day = Number(range.to.slice(8, 10));
    const to = wholeMonth ? prevEnd : addDays(prevStart, Math.min(day, Number(prevEnd.slice(8, 10))) - 1);
    return { from: prevStart, to, label: `${prevStart} to ${to}` };
  }
  const days = Math.round((Date.parse(`${range.to}T00:00:00Z`) - Date.parse(`${range.from}T00:00:00Z`)) / 86400000) + 1;
  const to = addDays(range.from, -1);
  const from = addDays(to, -(days - 1));
  return { from, to, label: `${from} to ${to}` };
}
