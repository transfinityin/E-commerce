import { afterAll, describe, expect, it } from 'vitest';
import { addUser, closeApp, createCompany } from '../../../tests/helpers/app';

afterAll(closeApp);

describe('Finance ledger and profit & loss', () => {
  it('records income and expenses and computes a correct P&L for a known data set', async () => {
    const c = await createCompany('Ledger Traders');
    const today = (await c.ok('GET', '/company')).company ? new Date().toISOString().slice(0, 10) : '';
    expect(today).toBeTruthy();
    await c.ok('POST', '/finance/transactions', { type: 'income', amount: 11800, taxAmount: 1800, category: 'Sales', description: 'Counter sales' });
    await c.ok('POST', '/finance/transactions', { type: 'income', amount: 5000, category: 'Services' });
    await c.ok('POST', '/finance/transactions', { type: 'expense', amount: 5900, taxAmount: 900, category: 'Stock purchase', pnlClass: 'direct' });
    await c.ok('POST', '/finance/transactions', { type: 'expense', amount: 2000, category: 'Rent' });
    const pnl = await c.ok('GET', '/finance/reports/pnl?period=today');
    expect(pnl.revenue).toBe(15000);
    expect(pnl.directCosts).toBe(5000);
    expect(pnl.operatingExpenses).toBe(2000);
    expect(pnl.grossProfit).toBe(10000);
    expect(pnl.netProfit).toBe(8000);
    expect(pnl.taxCollected).toBe(1800);
    expect(pnl.taxPaid).toBe(900);
    const manager = await addUser(c, 'manager');
    expect((await manager.get('/finance/transactions')).body.length).toBe(4);
  });
});
