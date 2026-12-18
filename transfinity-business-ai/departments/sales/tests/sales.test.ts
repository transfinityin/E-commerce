import { afterAll, describe, expect, it } from 'vitest';
import { addDays, todayInTz } from '@transfinity/shared';
import { listRequestTypes, requestDepartment } from '@transfinity/ai-core';
import { addUser, closeApp, createCompany, drainJobs, type Client } from '../../../tests/helpers/app';

afterAll(closeApp);

const today = todayInTz('Asia/Kolkata');
const day = (offset: number) => addDays(today, offset);
const decide = (founder: Client, id: string, decision: 'approve' | 'reject', note?: string) => founder.ok('POST', `/approvals/${id}/decision`, { decision, note });
const sale = (c: Client, date: string, channel: string, amount: number, product?: string) =>
  c.ok('POST', '/sales/orders', product ? { date, channel, items: [{ name: product, qty: 1, unitPrice: amount }] } : { date, channel, amount });
const financeLoaded = () => listRequestTypes().includes('finance:record_income');

describe('Sales: price list and Founder-approved price changes', () => {
  it('adds products, and changes a price only after the Founder approves', async () => {
    const c = await createCompany('Kovai Shirts');
    const manager = await addUser(c, 'manager');
    const employee = await addUser(c, 'employee');

    const shirt = await manager.ok('POST', '/sales/products', { name: 'Cotton Shirt', sku: 'SH-1', category: 'Shirts', unitPrice: 500, taxRate: 5 });
    expect(shirt.unit_price).toBe(500);
    expect((await manager.post('/sales/products', { name: 'cotton shirt', unitPrice: 450 })).status).toBe(409);
    expect((await employee.post('/sales/products', { name: 'Saree', unitPrice: 900 })).status).toBe(403);
    expect((await employee.ok('GET', '/sales/products')).length).toBe(1);

    // Non-price details are plain bookkeeping; a price in the same call is refused.
    expect((await manager.ok('PATCH', `/sales/products/${shirt.id}`, { category: 'Formal shirts' })).category).toBe('Formal shirts');
    expect((await manager.patch(`/sales/products/${shirt.id}`, { unitPrice: 1 })).status).toBe(400);

    const req = await manager.ok('POST', `/sales/products/${shirt.id}/price`, { newPrice: 550, reason: 'Supplier cost went up' });
    expect(req.executed).toBe(false);
    expect(req.approval.status).toBe('pending');
    expect(req.approval.actionType).toBe('sales.change_price');
    expect((await c.ok('GET', `/sales/products/${shirt.id}`)).unit_price).toBe(500);
    // The database itself refuses a price change outside an executing approval.
    await expect(c.db((db) => db.exec('UPDATE sales_products SET unit_price = 1 WHERE id = $1', [shirt.id]))).rejects.toThrow(/founder approval required/);
    await expect(c.db((db) => db.exec('UPDATE sales_products SET unit_price = 1, price_approval_id = $2 WHERE id = $1', [shirt.id, req.approval.id]))).rejects.toThrow(/founder approval required/);

    // Rejection changes nothing.
    expect((await decide(c, req.approval.id, 'reject', 'Keep the festival price')).status).toBe('rejected');
    const afterReject = await c.ok('GET', `/sales/products/${shirt.id}`);
    expect(afterReject.unit_price).toBe(500);
    expect(afterReject.price_history.length).toBe(0);

    const again = await manager.ok('POST', `/sales/products/${shirt.id}/price`, { newPrice: 540, reason: 'Smaller increase' });
    const done = await decide(c, again.approval.id, 'approve');
    expect(done.status).toBe('executed');
    expect(done.verified).toBe(true);
    const after = await c.ok('GET', `/sales/products/${shirt.id}`);
    expect(after.unit_price).toBe(540);
    expect(after.price_history[0]).toMatchObject({ old_price: 500, new_price: 540, approval_id: again.approval.id });

    // The Founder acting directly is an explicit, recorded approval.
    const direct = await c.ok('POST', `/sales/products/${shirt.id}/price`, { newPrice: 560, reason: 'Founder decision' });
    expect(direct.executed).toBe(true);
    expect(direct.approval.origin).toBe('founder_direct');
    expect((await c.ok('GET', `/sales/products/${shirt.id}`)).unit_price).toBe(560);
    expect((await c.post(`/sales/products/${shirt.id}/price`, { newPrice: 560, reason: 'Same again' })).status).toBe(409);

    const csv = 'Name,Price,SKU,Category,Tax Rate\nSilk Saree,2500,SR-1,Sarees,5\nCotton Shirt,1,SH-1,Shirts,5\n,100,,,\n';
    const imp = await manager.upload('/sales/products/import', { filename: 'prices.csv', contentType: 'text/csv', data: csv });
    expect(imp.body).toMatchObject({ imported: 1, skippedExisting: 1 });
    expect(imp.body.errors.length).toBe(1);
    expect((await c.ok('GET', `/sales/products/${shirt.id}`)).unit_price).toBe(560);
  });
});

describe('Sales: recording sales and posting them to Finance through the orchestration layer', () => {
  it('records daily totals and itemised bills, summarises them and asks Finance to book the income', async () => {
    const c = await createCompany('Daily Sales Stores');
    const employee = await addUser(c, 'employee');
    const manager = await addUser(c, 'manager');
    const shirt = await c.ok('POST', '/sales/products', { name: 'Cotton Shirt', unitPrice: 500, taxRate: 5 });

    const daily = await employee.ok('POST', '/sales/daily-entry', { channel: 'Store', amount: 12500, billCount: 25 });
    expect(daily).toMatchObject({ entry_type: 'daily_total', total: 12500, bill_count: 25, channel: 'store', sale_date: today });

    const bill = await employee.ok('POST', '/sales/orders', { channel: 'online', customerName: 'Priya', items: [{ productId: shirt.id, qty: 2 }], itemsText: 'Gift wrap, 1, 50' });
    expect(bill).toMatchObject({ subtotal: 1050, tax_amount: 50, total: 1100, payment_status: 'paid' });
    const detail = await c.ok('GET', `/sales/orders/${bill.id}`);
    expect(detail.items.map((i: any) => i.name).sort()).toEqual(['Cotton Shirt', 'Gift wrap']);

    expect((await employee.post('/sales/orders', { channel: 'store', amount: 10, date: day(5) })).status).toBe(400);
    expect((await employee.post('/sales/orders', { channel: 'store' })).status).toBe(400);
    expect((await employee.post('/sales/orders', { channel: 'store', itemsText: 'Unknown thing, 2' })).status).toBe(400);

    // Cross-department: every recorded sale becomes a request to Finance, routed and recorded by the AI CEO layer.
    const requests = await c.db((db) => db.query<any>("SELECT type, status, payload, error FROM department_requests WHERE from_department = 'sales' AND to_department = 'finance' ORDER BY created_at"));
    expect(requests.length).toBe(2);
    expect(requests[0].type).toBe('record_income');
    expect(requests[1].payload).toMatchObject({ amount: 1100, taxAmount: 50, category: 'Sales', sourceType: 'sales_order', sourceId: bill.id, counterparty: 'Priya' });
    if (financeLoaded()) {
      expect(requests.every((r) => r.status === 'completed')).toBe(true);
      expect(bill.finance_status).toBe('posted');
    } else {
      // Finance is not loaded in this run: the request ends "unsupported", the sale is kept and flagged.
      expect(requests.every((r) => r.status === 'unsupported')).toBe(true);
      expect(bill.finance_status).toBe('unavailable');
      const retry = await manager.ok('POST', `/sales/orders/${bill.id}/post-to-finance`);
      expect(retry.finance_status).toBe('unavailable');
      const dash = await c.ok('GET', '/departments/sales/dashboard');
      expect(dash.notices.some((n: any) => /not posted to Finance/.test(n.text))).toBe(true);
    }

    const summary = await c.ok('GET', '/sales/summary');
    expect(summary).toMatchObject({ total: 13600, count: 26 });
    expect(summary.byDay).toEqual([{ date: today, total: 13600, count: 26 }]);
    expect(summary.byChannel).toEqual([
      { channel: 'store', total: 12500 },
      { channel: 'online', total: 1100 },
    ]);

    expect((await employee.post(`/sales/orders/${bill.id}/void`, { reason: 'Entered twice' })).status).toBe(403);
    expect((await manager.ok('POST', `/sales/orders/${bill.id}/void`, { reason: 'Entered twice' })).status).toBe('void');
    expect((await c.ok('GET', '/sales/summary')).total).toBe(12500);
    expect((await manager.ok('POST', `/sales/orders/${daily.id}/payment`, { paymentStatus: 'partial' })).payment_status).toBe('partial');
  });

  it('imports a sales CSV once, even when the same file is uploaded twice', async () => {
    const c = await createCompany();
    const [y, m, d] = day(-2).split('-');
    const csv = `Date,Channel,Amount,Customer,Product,Qty,Unit Price,Bills\n${day(-1)},store,1000,Ravi,Saree,1,1000,\n${d}/${m}/${y},online,4500,,,,,9\n${day(-1)},store,abc,,,,,\nnot-a-date,store,10,,,,,\n`;
    const first = await c.upload('/sales/orders/import', { filename: 'sales.csv', contentType: 'text/csv', data: csv });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ imported: 2, duplicates: 0, totalImported: 5500 });
    expect(first.body.errors.map((e: any) => e.row)).toEqual([4, 5]);
    const second = await c.upload('/sales/orders/import', { filename: 'sales.csv', contentType: 'text/csv', data: csv });
    expect(second.body).toMatchObject({ imported: 0, duplicates: 2 });
    const summary = await c.ok('GET', `/sales/summary?from=${day(-2)}&to=${today}`);
    expect(summary).toMatchObject({ total: 5500, count: 10 });
    expect((await c.ok('GET', '/sales/analysis/top-products'))[0]).toMatchObject({ name: 'Saree', revenue: 1000 });
    expect((await c.upload('/sales/orders/import', { filename: 'empty.csv', contentType: 'text/csv', data: 'date,amount\n' })).status).toBe(400);
  });

  it('answers record_sale, sales_summary and create_deal requests from other departments (idempotent)', async () => {
    const c = await createCompany();
    const first = await c.db((db) => requestDepartment(db, { from: 'ecommerce', to: 'sales', type: 'record_sale', payload: { amount: 2360, taxAmount: 360, channel: 'online', customerName: 'Meena', items: [{ name: 'Kids frock', qty: 2, unitPrice: 1000 }], sourceType: 'ecom_order', sourceId: 'A-1001' } }));
    expect(first.status).toBe('completed');
    expect(first.response!.duplicate).toBe(false);
    const again = await c.db((db) => requestDepartment(db, { from: 'ecommerce', to: 'sales', type: 'record_sale', payload: { amount: 2360, channel: 'online', sourceType: 'ecom_order', sourceId: 'A-1001' } }));
    expect(again.response).toEqual({ saleId: first.response!.saleId, duplicate: true });
    expect((await c.ok('GET', '/sales/orders')).length).toBe(1);
    // Only the first call asked Finance to book income.
    expect((await c.db((db) => db.one<any>("SELECT count(*)::int AS n FROM department_requests WHERE to_department = 'finance' AND type = 'record_income'"))).n).toBe(1);

    const bad = await c.db((db) => requestDepartment(db, { from: 'ecommerce', to: 'sales', type: 'record_sale', payload: { channel: 'online' } }));
    expect(bad.status).toBe('failed');

    const summary = await c.db((db) => requestDepartment(db, { from: 'crm', to: 'sales', type: 'sales_summary', payload: {} }));
    expect(summary.response).toMatchObject({ total: 2360, count: 1, byChannel: [{ channel: 'online', total: 2360 }] });
    expect(Object.keys(summary.response!).sort()).toEqual(['byChannel', 'byDay', 'count', 'from', 'to', 'total']);

    const deal = await c.db((db) => requestDepartment(db, { from: 'crm', to: 'sales', type: 'create_deal', payload: { title: 'Uniform order', customerName: 'ABC School', value: 80000, sourceType: 'crm_lead', sourceId: 'lead-1' } }));
    expect(deal.response!.duplicate).toBe(false);
    const dup = await c.db((db) => requestDepartment(db, { from: 'crm', to: 'sales', type: 'create_deal', payload: { title: 'Uniform order', customerName: 'ABC School', sourceType: 'crm_lead', sourceId: 'lead-1' } }));
    expect(dup.response).toEqual({ dealId: deal.response!.dealId, duplicate: true });
    expect((await c.ok('GET', '/sales/deals'))[0]).toMatchObject({ title: 'Uniform order', stage: 'lead_in', value: 80000, source_type: 'crm_lead' });
  });
});

describe('Sales: deals pipeline', () => {
  it('moves a deal through the stages, records loss reasons and needs approval to assign it to someone else', async () => {
    const c = await createCompany();
    const manager = await addUser(c, 'manager', 'Mani Manager');
    const employee = await addUser(c, 'employee', 'Selvi Sales');

    const deal = await employee.ok('POST', '/sales/deals', { title: 'Wedding order', customerName: 'Lakshmi', value: 45000, expectedClose: day(10), nextStep: 'Send samples' });
    expect(deal).toMatchObject({ stage: 'lead_in', owner_id: employee.user.id });
    await employee.ok('POST', `/sales/deals/${deal.id}/stage`, { stage: 'qualified' });
    await employee.ok('POST', `/sales/deals/${deal.id}/activities`, { kind: 'call', note: 'Customer wants delivery before the 28th', nextStep: 'Prepare quotation' });
    expect((await employee.post(`/sales/deals/${deal.id}/stage`, { stage: 'lost' })).status).toBe(400);
    expect((await employee.post(`/sales/deals/${deal.id}/stage`, { stage: 'qualified' })).status).toBe(409);

    const other = await employee.ok('POST', '/sales/deals', { title: 'Corporate gifting', customerName: 'Zed Tech', value: 20000 });
    await employee.ok('POST', `/sales/deals/${other.id}/stage`, { stage: 'lost', lossReason: 'Price too high' });
    await employee.ok('POST', `/sales/deals/${deal.id}/stage`, { stage: 'won', note: 'Advance received' });

    const detail = await c.ok('GET', `/sales/deals/${deal.id}`);
    expect(detail).toMatchObject({ stage: 'won', next_step: 'Prepare quotation', owner_name: 'Selvi Sales' });
    expect(detail.activities.map((a: any) => a.kind)).toEqual(expect.arrayContaining(['system', 'stage_change', 'call']));
    const pipeline = await c.ok('GET', '/sales/analysis/pipeline');
    expect(pipeline).toMatchObject({ openCount: 0, winRatePct: 50, closed90d: { won: 1, lost: 1, wonValue: 45000 } });
    expect(pipeline.lossReasons).toEqual([{ reason: 'Price too high', count: 1 }]);

    // Assigning work to another person is consequential.
    const open = await manager.ok('POST', '/sales/deals', { title: 'School uniforms', customerName: 'ABC School', value: 90000 });
    const assign = await manager.ok('POST', `/sales/deals/${open.id}/assign`, { ownerId: employee.user.id });
    expect(assign.executed).toBe(false);
    expect((await c.ok('GET', `/sales/deals/${open.id}`)).owner_id).toBe(manager.user.id);
    await decide(c, assign.approval.id, 'approve');
    expect((await c.ok('GET', `/sales/deals/${open.id}`)).owner_name).toBe('Selvi Sales');
    // Taking a deal yourself needs no approval.
    expect((await manager.ok('POST', `/sales/deals/${open.id}/claim`)).owner_id).toBe(manager.user.id);
    expect((await manager.ok('GET', '/sales/deals?mine=true')).map((d: any) => d.title)).toEqual(['School uniforms']);
    expect((await manager.ok('GET', '/sales/team')).some((u: any) => u.name === 'Selvi Sales')).toBe(true);
  });
});

describe('Sales: quotations, discounts and sending (Founder approval)', () => {
  it('applies a large discount and sends a quotation only after the Founder says yes', async () => {
    const c = await createCompany('Quote Traders');
    const manager = await addUser(c, 'manager');
    await c.ok('POST', '/sales/products', { name: 'Silk Saree', unitPrice: 2000, taxRate: 5 });

    const created = await manager.ok('POST', '/sales/quotations', { customerName: 'Anitha', customerEmail: 'anitha@example.com', itemsText: 'Silk Saree, 5\nBlouse stitching, 5, 300', discountPct: 5, validDays: 10 });
    const q = created.quotation;
    expect(created.discountApproval).toBeNull();
    // 5 x 2000 + 5 x 300 = 11500; 5% discount = 575; tax 5% on the discounted sarees = 475.
    expect(q).toMatchObject({ quote_no: 'QT-00001', subtotal: 11500, discount_pct: 5, discount_amount: 575, tax_amount: 475, total: 11400, status: 'draft', valid_until: day(10) });

    // --- discount above the 10% threshold ---
    const big = await manager.ok('POST', `/sales/quotations/${q.id}/discount`, { discountPct: 25, reason: 'Bulk wedding order' });
    expect(big.applied).toBe(false);
    expect(big.approval.status).toBe('pending');
    expect(big.approval.costEstimate).toBe(2875);
    expect(big.quotation).toMatchObject({ discount_pct: 5, total: 11400, pending_approval: 'sales.approve_discount' });
    await expect(c.db((db) => db.exec('UPDATE sales_quotations SET discount_pct = 25 WHERE id = $1', [q.id]))).rejects.toThrow(/founder approval required/);
    await decide(c, big.approval.id, 'reject', 'Too much');
    expect((await c.ok('GET', `/sales/quotations/${q.id}`)).discount_pct).toBe(5);

    const mid = await manager.ok('POST', `/sales/quotations/${q.id}/discount`, { discountPct: 20, reason: 'Bulk wedding order' });
    const approved = await decide(c, mid.approval.id, 'approve');
    expect(approved.status).toBe('executed');
    expect(approved.verified).toBe(true);
    // 20% of 11500 = 2300; tax 5% on 8000 = 400.
    expect(await c.ok('GET', `/sales/quotations/${q.id}`)).toMatchObject({ discount_pct: 20, discount_amount: 2300, tax_amount: 400, total: 9600 });

    // --- sending is an external message ---
    const send = await manager.ok('POST', `/sales/quotations/${q.id}/send`, { channel: 'email', coverNote: 'Dear Anitha, here is our offer.' });
    expect(send.executed).toBe(false);
    expect(send.approval.status).toBe('pending');
    expect((await c.ok('GET', '/outbox')).length).toBe(0);
    expect(await c.ok('GET', `/sales/quotations/${q.id}`)).toMatchObject({ status: 'draft', pending_approval: 'sales.send_quotation' });
    expect((await manager.post(`/sales/quotations/${q.id}/send`, { channel: 'email' })).status).toBe(409);
    await expect(c.db((db) => db.exec("UPDATE sales_quotations SET status = 'sent' WHERE id = $1", [q.id]))).rejects.toThrow(/founder approval required/);
    // The manager cannot approve their own request.
    expect((await manager.post(`/approvals/${send.approval.id}/decision`, { decision: 'approve' })).status).toBe(403);

    const sent = await decide(c, send.approval.id, 'approve');
    expect(sent.status).toBe('executed');
    expect(sent.verified).toBe(true);
    const outbox = await c.ok('GET', '/outbox');
    expect(outbox.length).toBe(1);
    expect(outbox[0]).toMatchObject({ channel: 'email', to_address: 'anitha@example.com', approval_id: send.approval.id, status: 'queued' });
    expect(outbox[0].body).toContain('Quotation QT-00001 from Quote Traders');
    expect(outbox[0].body).toContain('Dear Anitha, here is our offer.');
    expect(outbox[0].body).toContain('Discount (20%)');
    expect(await c.ok('GET', `/sales/quotations/${q.id}`)).toMatchObject({ status: 'sent', sent_to: 'anitha@example.com', pending_approval: null });
    await drainJobs();
    // No SMTP is configured in tests: the message is honestly marked simulated, not delivered.
    expect((await c.ok('GET', '/outbox'))[0].status).toBe('simulated');

    expect((await manager.patch(`/sales/quotations/${q.id}`, { notes: 'late edit' })).status).toBe(409);
    expect((await manager.ok('POST', `/sales/quotations/${q.id}/outcome`, { status: 'accepted' })).status).toBe('accepted');
  });

  it('a rejected send changes nothing, and the discount threshold itself is Founder-controlled', async () => {
    const c = await createCompany();
    const manager = await addUser(c, 'manager');

    // A discount above the threshold at creation: the draft is saved WITHOUT it.
    const created = await manager.ok('POST', '/sales/quotations', { customerName: 'Bala', customerPhone: '+919876543210', items: [{ name: 'Banner printing', qty: 10, unitPrice: 400 }], discountPct: 30, discountReason: 'Repeat customer' });
    expect(created.discountApproval.executed).toBe(false);
    expect(created.quotation).toMatchObject({ discount_pct: 0, total: 4000, pending_approval: 'sales.approve_discount' });
    await decide(c, created.discountApproval.approval.id, 'reject');
    const q = created.quotation;

    const edited = await manager.ok('PATCH', `/sales/quotations/${q.id}`, { itemsText: 'Banner printing, 12, 400' });
    expect(edited.total).toBe(4800);

    const send = await manager.ok('POST', `/sales/quotations/${q.id}/send`, { channel: 'whatsapp' });
    expect(send.approval.payload.to).toBe('+919876543210');
    expect((await decide(c, send.approval.id, 'reject', 'Call the customer first')).status).toBe('rejected');
    expect((await c.ok('GET', '/outbox')).length).toBe(0);
    expect(await c.ok('GET', `/sales/quotations/${q.id}`)).toMatchObject({ status: 'draft', sent_at: null });
    expect((await manager.post(`/sales/quotations/${q.id}/outcome`, { status: 'accepted' })).status).toBe(409);
    expect((await manager.post(`/sales/quotations/${q.id}/send`, { channel: 'email' })).status).toBe(400); // no email address on the quotation

    // Threshold change: pending for the manager, effective only after approval.
    const policy = await manager.ok('POST', '/sales/settings/discount-threshold', { thresholdPct: 30, reason: 'Wholesale season' });
    expect(policy.executed).toBe(false);
    expect((await c.ok('GET', '/sales/settings'))[0].value).toBe(10);
    await expect(c.db((db) => db.exec('INSERT INTO sales_settings (company_id, discount_threshold_pct) VALUES ($1, 90)', [c.company.id]))).rejects.toThrow(/founder approval required/);
    expect((await decide(c, policy.approval.id, 'approve')).verified).toBe(true);
    expect((await c.ok('GET', '/sales/settings'))[0].value).toBe(30);
    const within = await manager.ok('POST', `/sales/quotations/${q.id}/discount`, { discountPct: 25, reason: 'Now within the limit' });
    expect(within).toMatchObject({ applied: true, approval: null });
    expect(within.quotation).toMatchObject({ discount_pct: 25, total: 3600 });

    // The Founder sending directly is executed immediately under a recorded approval.
    const direct = await c.ok('POST', `/sales/quotations/${q.id}/send`, { channel: 'whatsapp' });
    expect(direct.executed).toBe(true);
    expect((await c.ok('GET', '/outbox')).length).toBe(1);
  });
});

describe('Sales: tenant isolation', () => {
  it('a second company cannot see or touch the first company\u2019s sales records', async () => {
    const a = await createCompany('Company A');
    const b = await createCompany('Company B');
    const product = await a.ok('POST', '/sales/products', { name: 'Secret product', unitPrice: 999 });
    const order = await a.ok('POST', '/sales/orders', { channel: 'store', amount: 7777, customerName: 'Private Customer' });
    const deal = await a.ok('POST', '/sales/deals', { title: 'Secret deal', customerName: 'Hidden Ltd', value: 5 });
    const quote = (await a.ok('POST', '/sales/quotations', { customerName: 'Hidden Ltd', customerEmail: 'x@example.com', items: [{ name: 'Thing', qty: 1, unitPrice: 10 }] })).quotation;
    await a.ok('POST', '/sales/targets', { month: today.slice(0, 7), amount: 100000 });

    for (const path of ['/sales/products', '/sales/orders', '/sales/deals', '/sales/quotations', '/sales/targets', '/sales/analysis/top-products']) {
      expect(await b.ok('GET', path)).toEqual([]);
    }
    expect((await b.get(`/sales/products/${product.id}`)).status).toBe(404);
    expect((await b.get(`/sales/orders/${order.id}`)).status).toBe(404);
    expect((await b.get(`/sales/deals/${deal.id}`)).status).toBe(404);
    expect((await b.get(`/sales/quotations/${quote.id}`)).status).toBe(404);
    expect((await b.post(`/sales/orders/${order.id}/void`, { reason: 'not mine' })).status).toBe(404);
    expect((await b.post(`/sales/deals/${deal.id}/stage`, { stage: 'won' })).status).toBe(404);
    expect((await b.post(`/sales/products/${product.id}/price`, { newPrice: 1, reason: 'not mine' })).status).toBe(404);
    expect((await b.post(`/sales/quotations/${quote.id}/send`, { channel: 'email' })).status).toBe(404);
    expect((await b.ok('GET', '/sales/summary')).total).toBe(0);
    const chat = await b.ok('POST', '/ceo/chat', { message: "What are today's sales?" });
    expect(chat.answer).not.toContain('7,777');
    expect((await a.ok('GET', `/sales/orders/${order.id}`)).status).toBe('recorded');
  });
});

describe('Sales: AI CEO answers from recorded sales only', () => {
  it('says plainly when nothing is recorded (English and Tamil)', async () => {
    const c = await createCompany();
    const res = await c.ok('POST', '/ceo/chat', { message: "What are today's sales?" });
    expect(res.engine).toBe('rules');
    expect(res.answer).toMatch(/No sales are recorded yet/);
    expect(res.dataGaps.some((g: string) => /Daily sales entry/.test(g))).toBe(true);
    expect(res.evidence).toEqual([]);

    const why = await c.ok('POST', '/ceo/chat', { message: 'Why did sales decrease?' });
    expect(why.answer).toMatch(/cannot say whether sales decreased/);
    const top = await c.ok('POST', '/ceo/chat', { message: 'What are our top selling products?' });
    expect(top.answer).toMatch(/No product-level sales are recorded/);
    const pipe = await c.ok('POST', '/ceo/chat', { message: 'How is the sales pipeline?' });
    expect(pipe.answer).toMatch(/No deals are recorded/);

    const ta = await c.ok('POST', '/ceo/chat', { message: 'இன்றைய விற்பனை எவ்வளவு?' });
    expect(ta.language).toBe('ta');
    expect(ta.answer).toContain('பதிவு செய்யப்படவில்லை');
  });

  it("reports today's sales, a measured breakdown of a decrease, top products and the pipeline", async () => {
    const c = await createCompany('Chat Sales Co');
    // Previous 7 days: store 3 x 3000 (Saree), online 3 x 500. Last 7 days: store 3 x 1000, online 3 x 500.
    for (const off of [-13, -10, -8]) {
      await sale(c, day(off), 'store', 3000, 'Saree');
      await sale(c, day(off), 'online', 500, 'Dhoti');
    }
    for (const off of [-5, -3, 0]) {
      await sale(c, day(off), 'store', 1000, 'Saree');
      await sale(c, day(off), 'online', 500, 'Dhoti');
    }
    await sale(c, day(-1), 'store', 750); // a total without items
    await sale(c, day(-7), 'store', 2000, 'Saree');

    const todayRes = await c.ok('POST', '/ceo/chat', { message: "What are today's sales?" });
    expect(todayRes.answer).toContain("Today's recorded sales");
    expect(todayRes.answer).toContain('1,500.00');
    expect(todayRes.answer).toContain('2 bill(s)');
    expect(todayRes.answer).toMatch(/Yesterday: .*750\.00 \(\+100%\)/);
    expect(todayRes.answer).toMatch(/Same weekday last week: .*2,000\.00 \(-25%\)/);
    expect(todayRes.evidence.length).toBeGreaterThan(0);
    expect(todayRes.evidence.every((e: any) => e.verified)).toBe(true);
    expect(todayRes.departmentsConsulted).toContain('sales');
    const daily = await c.ok('GET', '/sales/analysis/daily');
    // Previous 7 days: 2000 + 1500 + 1500 + 750 = 5750 over 4 recorded days.
    expect(daily).toMatchObject({ today: 1500, yesterday: 750, sameWeekdayLastWeek: 2000, sevenDayAverage: 821.43, sevenDayRecordedDays: 4 });

    const why = await c.ok('POST', '/ceo/chat', { message: 'Why did sales decrease?' });
    // Last 7 days: 4500 + 750 = 5250. The 7 days before: 10500 + 2000 = 12500.
    expect(why.answer).toContain('Recorded sales fell by');
    expect(why.answer).toContain('7,250.00');
    expect(why.answer).toContain('(-58%)');
    expect(why.answer).toContain('Largest negative contributors');
    expect(why.answer).toMatch(/Channel: store .*-₹?7,250\.00|Channel: store -/);
    expect(why.answer).toMatch(/Product: Saree/);
    expect(why.answer).toMatch(/footfall/);
    expect(why.answer).toMatch(/not WHY/);
    expect(why.dataGaps.length).toBeGreaterThan(0);
    expect(why.evidence.some((e: any) => e.kind === 'calculation')).toBe(true);
    const change = await c.ok('GET', '/sales/analysis/change?period=week');
    expect(change).toMatchObject({ change: -7250, changePct: -58, current: { total: 5250, count: 7 }, previous: { total: 12500, count: 7 } });
    // The two effects always add up to the measured change.
    expect(Math.round((change.effects.orderCount + change.effects.averageOrderValue) * 100) / 100).toBe(-7250);
    expect(change.byChannel[0]).toMatchObject({ name: 'store', change: -7250 });
    expect(change.largestNegative[0].change).toBeLessThanOrEqual(-7250);

    const taWhy = await c.ok('POST', '/ceo/chat', { message: 'விற்பனை ஏன் குறைந்தது?' });
    expect(taWhy.language).toBe('ta');
    expect(taWhy.answer).toContain('குறைந்துள்ளது');
    expect(taWhy.answer).toContain('7,250.00');

    const top = await c.ok('POST', '/ceo/chat', { message: 'What are our top selling products?' });
    expect(top.answer).toMatch(/1\. Saree — .*14,000\.00/);
    expect(top.answer).toMatch(/2\. Dhoti — .*3,000\.00/);
    expect(top.dataGaps.some((g: string) => /recorded without products/.test(g))).toBe(true);

    await c.ok('POST', '/sales/deals', { title: 'Temple festival order', customerName: 'Murugan Trust', value: 60000, stage: 'proposal' });
    const pipe = await c.ok('POST', '/ceo/chat', { message: 'How is the sales pipeline?' });
    expect(pipe.answer).toContain('1 open deal(s)');
    expect(pipe.answer).toContain('60,000.00');
    expect(pipe.answer).toMatch(/win rate cannot be calculated/);

    const target = await c.ok('POST', '/ceo/chat', { message: 'Are we on track for the sales target?' });
    expect(target.answer).toMatch(/No sales target is set/);
  });

  it('does not report a decrease when the records show growth', async () => {
    const c = await createCompany();
    await sale(c, day(-9), 'store', 1000);
    await sale(c, day(-2), 'store', 1800);
    const why = await c.ok('POST', '/ceo/chat', { message: 'Why are sales down?' });
    expect(why.answer).toMatch(/do not show a decrease/);
    expect(why.answer).toContain('(+80%)');
  });
});

describe('Sales: analyzers, snapshot, dashboard and declared UI', () => {
  it('raises insights from real records and none without data', async () => {
    const empty = await createCompany();
    await empty.ok('POST', '/ceo/analyze');
    expect((await empty.ok('GET', '/ceo/insights')).filter((i: any) => i.department === 'sales')).toEqual([]);

    const c = await createCompany('Insight Sales Co');
    for (const off of [-10, -9, -8]) await sale(c, day(off), 'store', 2000, 'Saree');
    for (const off of [-3, -2, -1]) await sale(c, day(off), 'store', 300, 'Saree');
    await c.ok('POST', '/sales/targets', { month: today.slice(0, 7), amount: 1000000 });
    const deal = await c.ok('POST', '/sales/deals', { title: 'Hotel linen supply', customerName: 'Hotel Annapoorna', value: 150000 });
    await c.db((db) => db.exec("UPDATE sales_deals SET last_activity_at = now() - interval '20 days' WHERE id = $1", [deal.id]));

    const run = await c.ok('POST', '/ceo/analyze');
    expect(run.errors).toEqual([]);
    const insights = (await c.ok('GET', '/ceo/insights')).filter((i: any) => i.department === 'sales');
    const drop = insights.find((i: any) => i.kind === 'sales_drop');
    expect(drop.title).toBe('Recorded sales are down 85% week over week');
    expect(drop.severity).toBe('critical');
    expect(drop.detail).toContain('product Saree');
    expect(drop.evidence.length).toBeGreaterThan(0);
    const stale = insights.find((i: any) => i.kind === 'stale_deals');
    expect(stale.title).toContain('1 open deal(s)');
    expect(stale.detail).toContain('Hotel linen supply');
    if (Number(today.slice(8)) >= 5) {
      const shortfall = insights.find((i: any) => i.kind === 'target_shortfall');
      expect(shortfall.title).toMatch(/^Estimate:/);
      expect(shortfall.evidence.some((e: any) => e.verified === false)).toBe(true);
    }
    // Running again does not repeat the same findings.
    await c.ok('POST', '/ceo/analyze');
    expect((await c.ok('GET', '/ceo/insights')).filter((i: any) => i.department === 'sales').length).toBe(insights.length);

    const target = await c.ok('GET', '/sales/analysis/target');
    expect(target.target).toBe(1000000);
    expect(target.projected).toBeGreaterThan(0);
    expect((await c.ok('GET', '/sales/targets'))[0]).toMatchObject({ month: today.slice(0, 7), target_amount: 1000000 });
    const chat = await c.ok('POST', '/ceo/chat', { message: 'Are we on track for the sales target?' });
    expect(chat.answer).toMatch(/Estimate \(not a record\)/);
    expect(chat.evidence.some((e: any) => e.verified === false)).toBe(true);

    const overview = await c.ok('GET', '/ceo/overview');
    const snap = overview.snapshots.find((s: any) => s.department === 'sales');
    expect(snap.metrics.map((m: any) => m.key)).toEqual(expect.arrayContaining(['sales_today', 'sales_month', 'target_attainment', 'pipeline_value']));
    expect(snap.metrics.every((m: any) => m.verified)).toBe(true);

    const dash = await c.ok('GET', '/departments/sales/dashboard');
    expect(dash.kpis.length).toBeGreaterThanOrEqual(6);
    expect(dash.kpis.find((k: any) => k.key === 'projection').verified).toBe(false);
    expect(dash.charts.map((ch: any) => ch.key)).toEqual(['daily', 'channels', 'products', 'pipeline']);
    expect(dash.charts[0].data.length).toBe(6);
    expect(dash.tables.find((t: any) => t.key === 'stale').rows.length).toBe(1);
    expect(dash.notices.some((n: any) => n.level === 'limitation')).toBe(true);
  });

  it('every list screen declared in the UI is backed by a working endpoint', async () => {
    const c = await createCompany();
    const meta = await c.ok('GET', '/departments/sales/ui');
    expect(meta.ui.resources.length).toBeGreaterThanOrEqual(6);
    for (const r of meta.ui.resources) {
      const res = await c.get(r.list.path);
      expect(res.status, r.list.path).toBe(200);
      expect(Array.isArray(res.body), r.list.path).toBe(true);
    }
    expect(meta.ui.actions.map((a: any) => a.key)).toEqual(expect.arrayContaining(['daily_entry', 'import_sales']));
    expect(meta.features.every((f: any) => ['working', 'partial', 'planned'].includes(f.status))).toBe(true);
    const viewer = await addUser(c, 'viewer');
    expect((await viewer.get('/sales/orders')).status).toBe(403);
  });
});
