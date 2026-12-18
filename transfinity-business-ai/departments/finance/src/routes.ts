import { z } from 'zod';
import { ROLE_SETS, badRequest, formatMoney, notFound } from '@transfinity/shared';
import { audit } from '@transfinity/database';
import { idParams, type RouteKit } from '@transfinity/department-kit';
import { requestAction } from '@transfinity/approval-engine';
import { budgetPayload } from './actions';
import {
  cashPosition,
  getTransaction,
  importTransactionsCsv,
  listAccounts,
  listTransactions,
  PERIODS,
  PNL_CLASSES,
  postTransaction,
  previousComparablePeriod,
  resolvePeriod,
  updateTransaction,
  verifyTransaction,
  voidTransaction,
} from './ledger';
import { ageingReport, annualReport, budgetStatus, calculateRoi, cashFlow, cashRunway, expenseComparison, forecast, profitAndLoss, simulateScenario } from './reports';
import { billingRoutes } from './routes-billing';
import { blank, money, optBool, optDate, optMoney, optText } from './schemas';

const txnInput = z.object({
  type: z.enum(['income', 'expense']),
  date: optDate,
  amount: money,
  taxAmount: optMoney,
  category: optText(80),
  pnlClass: blank(z.enum(PNL_CLASSES)),
  description: optText(500),
  counterparty: optText(200),
  paymentMethod: optText(40),
  accountId: blank(z.uuid()),
  verified: optBool,
});

const periodQuery = z.object({ from: optDate, to: optDate, period: blank(z.enum(PERIODS)) });

export function routes(kit: RouteKit): void {
  // ---------------- ledger ----------------
  kit.route({
    method: 'GET',
    path: '/transactions',
    query: z.object({
      type: blank(z.enum(['income', 'expense'])),
      from: optDate,
      to: optDate,
      category: optText(80),
      status: blank(z.enum(['posted', 'void'])),
      verified: optBool,
      sourceType: optText(60),
      q: optText(100),
      limit: blank(z.coerce.number().int().min(1).max(1000)),
    }),
    handler: ({ db, query }) => listTransactions(db, query),
  });
  kit.route({
    method: 'POST',
    path: '/transactions',
    body: txnInput,
    async handler({ db, actor, body, company }) {
      const { transaction } = await postTransaction(db, { ...body, date: body.date ?? company.today, sourceType: 'manual', createdBy: actor.userId });
      await audit(db, actor, {
        action: 'finance.transaction.create',
        entityType: 'fin_transaction',
        entityId: transaction.id,
        summary: `Recorded ${transaction.type} of ${formatMoney(transaction.amount, company.currency)} (${transaction.category}) dated ${transaction.txn_date}`,
      });
      return transaction;
    },
  });
  kit.route({ method: 'GET', path: '/transactions/:id', params: idParams, handler: ({ db, params }) => getTransaction(db, params.id) });
  kit.route({
    method: 'PATCH',
    path: '/transactions/:id',
    params: idParams,
    body: txnInput.partial().omit({ verified: true }),
    async handler({ db, actor, params, body }) {
      const { before, after } = await updateTransaction(db, params.id, body);
      const changed = Object.fromEntries(Object.keys(after).filter((k) => !['updated_at'].includes(k) && String(before[k]) !== String(after[k])).map((k) => [k, { from: before[k], to: after[k] }]));
      await audit(db, actor, { action: 'finance.transaction.update', entityType: 'fin_transaction', entityId: params.id, summary: `Edited ledger entry (${Object.keys(changed).join(', ') || 'no change'})`, data: { changed } });
      return after;
    },
  });
  kit.route({
    method: 'POST',
    path: '/transactions/:id/void',
    params: idParams,
    body: z.object({ reason: z.string().min(3).max(300) }),
    async handler({ db, actor, params, body }) {
      const row = await voidTransaction(db, params.id, actor.userId, body.reason);
      await audit(db, actor, { action: 'finance.transaction.void', entityType: 'fin_transaction', entityId: params.id, summary: `Voided ${row.type} of ${row.amount} dated ${row.txn_date}: ${body.reason}` });
      return row;
    },
  });
  kit.route({
    method: 'POST',
    path: '/transactions/:id/verify',
    params: idParams,
    async handler({ db, actor, params }) {
      const row = await verifyTransaction(db, params.id);
      await audit(db, actor, { action: 'finance.transaction.verify', entityType: 'fin_transaction', entityId: params.id, summary: `Verified ${row.type} of ${row.amount} dated ${row.txn_date}` });
      return row;
    },
  });
  kit.route({
    method: 'POST',
    path: '/transactions/import',
    upload: true,
    async handler({ db, actor, file }) {
      if (!file || file.data.length === 0) throw badRequest('Attach a CSV file in the "file" field');
      if (file.data.length > 5 * 1024 * 1024) throw badRequest('The CSV file is larger than 5 MB');
      const result = await importTransactionsCsv(db, file.data.toString('utf8'), actor.userId);
      await audit(db, actor, {
        action: 'finance.transaction.import',
        entityType: 'fin_transaction',
        summary: `CSV import "${file.filename}": ${result.imported} imported, ${result.duplicates} duplicate(s) skipped, ${result.errors.length} row(s) rejected`,
        data: { filename: file.filename, ...result, errors: result.errors.slice(0, 50) },
      });
      return result;
    },
  });
  kit.route({
    method: 'GET',
    path: '/categories',
    handler: ({ db }) => db.query("SELECT category, type, count(*)::int AS entries FROM fin_transactions WHERE status = 'posted' GROUP BY category, type ORDER BY type, category"),
  });

  // ---------------- accounts & cash ----------------
  kit.route({ method: 'GET', path: '/accounts', handler: ({ db }) => listAccounts(db) });
  kit.route({
    method: 'POST',
    path: '/accounts',
    roles: ROLE_SETS.admins,
    body: z.object({ name: z.string().min(1).max(80), type: z.enum(['cash', 'bank', 'wallet', 'other']).default('bank'), openingBalance: blank(z.coerce.number().min(-1e11).max(1e11)), openingDate: optDate, notes: optText(300) }),
    async handler({ db, actor, body, company }) {
      const dup = await db.maybeOne('SELECT 1 FROM fin_accounts WHERE lower(name) = lower($1)', [body.name.trim()]);
      if (dup) throw badRequest(`An account named "${body.name.trim()}" already exists`);
      const row = await db.insert('fin_accounts', { name: body.name.trim(), type: body.type, opening_balance: body.openingBalance ?? 0, opening_date: body.openingDate ?? null, notes: body.notes ?? null, created_by: actor.userId });
      await audit(db, actor, { action: 'finance.account.create', entityType: 'fin_account', entityId: row.id, summary: `Added ${row.type} account "${row.name}" with opening balance ${formatMoney(row.opening_balance, company.currency)}` });
      return row;
    },
  });
  kit.route({
    method: 'PATCH',
    path: '/accounts/:id',
    roles: ROLE_SETS.admins,
    params: idParams,
    body: z.object({ name: blank(z.string().min(1).max(80)), type: blank(z.enum(['cash', 'bank', 'wallet', 'other'])), openingBalance: blank(z.coerce.number().min(-1e11).max(1e11)), openingDate: optDate, archived: optBool, notes: optText(300) }),
    async handler({ db, actor, params, body }) {
      const before = await db.maybeOne<any>('SELECT * FROM fin_accounts WHERE id = $1', [params.id]);
      if (!before) throw notFound('Account');
      const row = await db.update('fin_accounts', params.id, { name: body.name?.trim(), type: body.type, opening_balance: body.openingBalance, opening_date: body.openingDate, archived: body.archived, notes: body.notes });
      await audit(db, actor, { action: 'finance.account.update', entityType: 'fin_account', entityId: params.id, summary: `Updated account "${row!.name}"`, data: { before: { name: before.name, opening_balance: before.opening_balance, archived: before.archived }, after: body } });
      return row;
    },
  });

  // ---------------- budgets (changes go to the Founder) ----------------
  kit.route({
    method: 'GET',
    path: '/budgets',
    query: z.object({ month: blank(z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM')) }),
    handler: ({ db, query }) => budgetStatus(db, query.month ?? null),
  });
  kit.route({
    method: 'POST',
    path: '/budgets',
    body: z.object({ category: z.string().min(1).max(80), month: blank(budgetPayload.shape.month), amount: z.coerce.number().nonnegative().max(1e11), notes: optText(300) }),
    async handler({ db, actor, body, company }) {
      const month = body.month ?? company.today.slice(0, 7);
      const current = (await budgetStatus(db, month)).find((b) => b.category.toLowerCase() === body.category.trim().toLowerCase());
      return requestAction(db, actor, {
        actionType: 'finance.set_budget',
        title: `${current ? 'Change' : 'Set'} ${body.category.trim()} budget for ${month} to ${formatMoney(body.amount, company.currency)}`,
        summary: current
          ? `Change the ${month} budget for "${current.category}" from ${formatMoney(current.budget, company.currency)} to ${formatMoney(body.amount, company.currency)}. Spent so far: ${formatMoney(current.spent, company.currency)}.${body.notes ? `\n${body.notes}` : ''}`
          : `Set a ${month} spending budget of ${formatMoney(body.amount, company.currency)} for "${body.category.trim()}".${body.notes ? `\n${body.notes}` : ''}`,
        payload: { category: body.category.trim(), month, amount: body.amount, notes: body.notes },
        currency: company.currency,
        evidence: current ? [{ kind: 'record', label: `Current ${month} budget and spending for ${current.category}`, ref: `fin_budgets:${current.id}`, verified: true }] : [],
        risks: ['Budget alerts and budget checks for other departments will use the new amount.'],
      });
    },
  });

  // ---------------- reports ----------------
  kit.route({
    method: 'GET',
    path: '/reports/pnl',
    query: periodQuery,
    async handler({ db, query, company }) {
      const pnl = await profitAndLoss(db, resolvePeriod(company.today, query));
      return { ...pnl, items: pnl.byCategory };
    },
  });
  kit.route({ method: 'GET', path: '/reports/today', handler: ({ db, company }) => profitAndLoss(db, { from: company.today, to: company.today }) });
  kit.route({
    method: 'GET',
    path: '/reports/cash-flow',
    query: periodQuery.extend({ granularity: blank(z.enum(['day', 'month'])) }),
    handler: ({ db, query, company }) => cashFlow(db, resolvePeriod(company.today, query), query.granularity ?? 'day'),
  });
  kit.route({ method: 'GET', path: '/reports/cash-position', handler: async ({ db, company }) => ({ ...(await cashPosition(db, company.today)), runway: await cashRunway(db, company.today) }) });
  kit.route({
    method: 'GET',
    path: '/reports/expense-comparison',
    query: periodQuery.extend({ previousFrom: optDate, previousTo: optDate }),
    async handler({ db, query, company }) {
      const current = resolvePeriod(company.today, query);
      if (Boolean(query.previousFrom) !== Boolean(query.previousTo)) throw badRequest('Give both previousFrom and previousTo, or neither');
      const previous = query.previousFrom ? { from: query.previousFrom, to: query.previousTo!, label: `${query.previousFrom} to ${query.previousTo}` } : previousComparablePeriod(current);
      return expenseComparison(db, current, previous);
    },
  });
  kit.route({ method: 'GET', path: '/reports/ageing', handler: ({ db, company }) => ageingReport(db, company.today) });
  kit.route({
    method: 'GET',
    path: '/reports/monthly',
    query: z.object({ year: blank(z.coerce.number().int().min(2000).max(2100)) }),
    handler: ({ db, query, company }) => annualReport(db, query.year ?? Number(company.today.slice(0, 4))),
  });
  kit.route({
    method: 'GET',
    path: '/reports/forecast',
    query: z.object({ months: blank(z.coerce.number().int().min(1).max(12)) }),
    handler: ({ db, query, company }) => forecast(db, company.today, query.months ?? 3),
  });
  kit.route({
    method: 'POST',
    path: '/reports/scenario',
    body: z.object({
      revenueChangePct: blank(z.coerce.number().min(-100).max(1000)),
      expenseChangePct: blank(z.coerce.number().min(-100).max(1000)),
      newMonthlyCost: blank(z.coerce.number().min(-1e11).max(1e11)),
      months: blank(z.coerce.number().int().min(1).max(36)),
    }),
    handler: ({ db, body, company }) => simulateScenario(db, company.today, body),
  });
  kit.route({
    method: 'POST',
    path: '/reports/roi',
    body: z.object({ investment: money, attributableRevenue: z.coerce.number().min(0).max(1e11), attributableCosts: optMoney, months: blank(z.coerce.number().positive().max(600)) }),
    handler: async ({ body }) => ({ ...calculateRoi(body), verified: false, note: 'Calculated from the figures you entered, not from ledger records.' }),
  });

  billingRoutes(kit);
}
