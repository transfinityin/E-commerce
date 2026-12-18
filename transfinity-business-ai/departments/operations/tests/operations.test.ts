import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requestDepartment } from '@transfinity/ai-core';
import { addDays, todayInTz } from '@transfinity/shared';
import { addUser, closeApp, createCompany, drainJobs, type Client } from '../../../tests/helpers/app';

afterAll(closeApp);

const today = todayInTz('Asia/Kolkata');

async function seed(c: Client) {
  const supplier = await c.ok('POST', '/operations/suppliers', { name: 'Tirupur Knits', contactName: 'Ravi', email: 'orders@tirupurknits.example', phone: '9000000001', leadTimeDays: 5, rating: 4, ratingNotes: 'Reliable, sometimes late in festival season' });
  const shirt = await c.ok('POST', '/operations/items', { sku: 'SHIRT-M', name: 'Cotton shirt M', category: 'Shirts', unit: 'pcs', reorderLevel: 10, reorderQty: 40, unitCost: 300, preferredSupplierId: supplier.id, openingStock: 25 });
  const saree = await c.ok('POST', '/operations/items', { sku: 'SAREE-01', name: 'Silk saree', category: 'Sarees', reorderLevel: 2, reorderQty: 5, unitCost: 1500, openingStock: 4 });
  return { supplier, shirt, saree };
}

describe('Inventory and the stock ledger', () => {
  let c: Client;
  let employee: Client;
  let viewer: Client;
  let s: Awaited<ReturnType<typeof seed>>;

  beforeAll(async () => {
    c = await createCompany('Ledger Looms');
    employee = await addUser(c, 'employee', 'Store Keeper');
    viewer = await addUser(c, 'viewer');
    s = await seed(c);
  });

  it('records opening stock as the first ledger entry and rejects duplicate SKUs', async () => {
    expect(s.shirt.on_hand).toBe(25);
    expect(s.shirt.preferred_supplier).toBe('Tirupur Knits');
    const detail = await c.ok('GET', `/operations/items/${s.shirt.id}`);
    expect(detail.movements).toHaveLength(1);
    expect(detail.movements[0]).toMatchObject({ direction: 'in', qty_delta: 25, balance_after: 25, reason: 'Opening stock', source_type: 'opening_stock' });
    expect((await c.post('/operations/items', { sku: 'shirt-m', name: 'Duplicate' })).status).toBe(409);
  });

  it('changes stock only through ledger entries, keeps running balances and refuses to oversell by hand', async () => {
    const out = await employee.ok('POST', `/operations/items/${s.shirt.id}/movements`, { direction: 'out', qty: 6, reason: 'Sold at the counter' });
    expect(out.item.on_hand).toBe(19);
    expect(out.movement).toMatchObject({ qty_delta: -6, qty: 6, balance_after: 19, actor_type: 'user' });
    const inn = await employee.ok('POST', `/operations/items/${s.shirt.id}/movements`, { direction: 'in', qty: 2, reason: 'Customer exchange returned to shelf' });
    expect(inn.item.on_hand).toBe(21);

    const tooMuch = await employee.post(`/operations/items/${s.shirt.id}/movements`, { direction: 'out', qty: 500, reason: 'Typo' });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.message).toContain('Only 21');
    // Stock count corrections are for managers; viewers cannot write at all.
    expect((await employee.post(`/operations/items/${s.shirt.id}/movements`, { direction: 'adjust', qty: -1, reason: 'Count' })).status).toBe(400);
    expect((await viewer.post(`/operations/items/${s.shirt.id}/movements`, { direction: 'in', qty: 1, reason: 'x' })).status).toBe(403);
    const adj = await c.ok('POST', `/operations/items/${s.shirt.id}/movements`, { direction: 'adjust', qty: -1, reason: 'Stock count: one damaged' });
    expect(adj.item.on_hand).toBe(20);

    // Ledger integrity: the item balance equals the sum of the ledger and each row carries its running balance.
    const ledger = await c.db((db) => db.query<any>('SELECT qty_delta, balance_after FROM ops_stock_movements WHERE item_id = $1 ORDER BY created_at, balance_after DESC', [s.shirt.id]));
    expect(ledger.reduce((sum, m) => sum + m.qty_delta, 0)).toBe(20);
    const item = await c.db((db) => db.one<any>('SELECT on_hand, last_movement_at FROM ops_items WHERE id = $1', [s.shirt.id]));
    expect(item.on_hand).toBe(20);
    expect(item.last_movement_at).toBeTruthy();
    const list = await c.ok('GET', '/operations/movements');
    expect(list.length).toBe(5);
    expect(list.some((m: any) => m.actor_name === 'Store Keeper')).toBe(true);
  });

  it('the database itself refuses any other way of changing stock or rewriting the ledger', async () => {
    await expect(c.db((db) => db.exec('UPDATE ops_items SET on_hand = 999 WHERE id = $1', [s.shirt.id]))).rejects.toThrow(/permission denied/);
    await expect(c.db((db) => db.exec('UPDATE ops_stock_movements SET qty_delta = 1000'))).rejects.toThrow(/permission denied/);
    await expect(c.db((db) => db.exec('DELETE FROM ops_stock_movements'))).rejects.toThrow(/permission denied/);
    await expect(c.db((db) => db.exec('DELETE FROM ops_items WHERE id = $1', [s.shirt.id]))).rejects.toThrow(/permission denied/);
    // A new item cannot be created with stock in it.
    const planted = await c.db((db) => db.one<any>("INSERT INTO ops_items (company_id, sku, name, on_hand) VALUES ($1, 'PLANTED', 'Planted', 50) RETURNING on_hand", [c.company.id]));
    expect(planted.on_hand).toBe(0);
    // A ledger row for an item of another company is refused.
    const other = await createCompany();
    await expect(other.db((db) => db.exec("INSERT INTO ops_stock_movements (company_id, item_id, direction, qty_delta, reason) VALUES ($1, $2, 'in', 5, 'planted')", [other.company.id, s.shirt.id]))).rejects.toThrow(/does not belong to this company/);
    expect((await c.ok('GET', `/operations/items/${s.shirt.id}`)).on_hand).toBe(20);
  });

  it('values the stock at quantity × last unit cost and lists what is low', async () => {
    const v = await c.ok('GET', '/operations/valuation');
    expect(v.total).toBe(20 * 300 + 4 * 1500);
    expect(v.byCategory.find((b: any) => b.category === 'Sarees').value).toBe(6000);
    expect((await c.ok('GET', '/operations/low-stock')).length).toBe(0);
    await c.ok('POST', `/operations/items/${s.saree.id}/movements`, { direction: 'out', qty: 3, reason: 'Sold' });
    const low = await c.ok('GET', '/operations/items?low=true');
    expect(low.map((i: any) => i.sku)).toEqual(['SAREE-01']);
    expect(low[0].is_low).toBe(true);
  });

  it('imports items, opening stock and stock counts from CSV and reports bad rows', async () => {
    const csv = ['sku,name,category,unit,reorder_level,reorder_qty,unit_cost,opening_stock,supplier', 'KURTA-L,Kurta L,Kurtas,pcs,5,20,450,12,Tirupur Knits', 'SHIRT-M,Cotton shirt M (new name),Shirts,pcs,12,40,310,999,', ',Missing sku,,,,,,,', 'BAD-1,Bad number,,,x,,,,', 'DHOTI-1,Dhoti,Dhotis,pcs,0,0,200,3,Unknown Mills'].join('\n');
    const res = await c.upload('/operations/items/import', { filename: 'items.csv', contentType: 'text/csv', data: csv });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ rows: 5, created: 2, updated: 1, stockMovements: 2 });
    expect(res.body.errors.map((e: any) => e.row)).toEqual([4, 5, 6]);
    const items = await c.ok('GET', '/operations/items');
    const kurta = items.find((i: any) => i.sku === 'KURTA-L');
    expect(kurta).toMatchObject({ on_hand: 12, unit_cost: 450, preferred_supplier: 'Tirupur Knits' });
    // Existing item: description updated, stock untouched in "opening" mode.
    expect(items.find((i: any) => i.sku === 'SHIRT-M')).toMatchObject({ name: 'Cotton shirt M (new name)', reorder_level: 12, unit_cost: 310, on_hand: 20 });

    const count = await c.upload('/operations/items/import', { filename: 'count.csv', contentType: 'text/csv', data: 'sku,quantity\nSHIRT-M,18\nKURTA-L,12\n' }, { stockMode: 'count' });
    expect(count.body).toMatchObject({ updated: 2, stockMovements: 1 });
    const shirt = await c.ok('GET', `/operations/items/${s.shirt.id}`);
    expect(shirt.on_hand).toBe(18);
    expect(shirt.movements[0]).toMatchObject({ direction: 'adjust', qty_delta: -2, balance_after: 18 });
    expect((await c.upload('/operations/items/import', { filename: 'empty.csv', contentType: 'text/csv', data: 'name\nNo sku column\n' })).status).toBe(400);
    expect((await employee.upload('/operations/items/import', { filename: 'items.csv', contentType: 'text/csv', data: csv })).status).toBe(403);
  });

  it('answers stock_level and applies adjust_stock exactly once for other departments', async () => {
    const ask = (type: string, payload: Record<string, unknown>) => c.db((db) => requestDepartment(db, { from: 'ecommerce', to: 'operations', type, payload }));
    const level = await ask('stock_level', { sku: 'SHIRT-M' });
    expect(level.status).toBe('completed');
    expect(level.response).toEqual({ known: true, sku: 'SHIRT-M', name: 'Cotton shirt M (new name)', onHand: 18, reorderLevel: 12 });
    expect((await ask('stock_level', { sku: 'NOPE' })).response).toEqual({ known: false, sku: 'NOPE' });

    const first = await ask('adjust_stock', { sku: 'SHIRT-M', qtyDelta: -3, reason: 'Online order WEB-1', sourceType: 'ecommerce_order', sourceId: 'order-1' });
    expect(first.response).toMatchObject({ known: true, onHand: 15, duplicate: false });
    const again = await ask('adjust_stock', { sku: 'SHIRT-M', qtyDelta: -3, reason: 'Online order WEB-1', sourceType: 'ecommerce_order', sourceId: 'order-1' });
    expect(again.response).toMatchObject({ known: true, onHand: 15, duplicate: true });
    expect((await ask('adjust_stock', { sku: 'NOPE', qtyDelta: -1, reason: 'x', sourceType: 'ecommerce_order', sourceId: 'order-2' })).response).toEqual({ known: false });
    expect((await ask('adjust_stock', { sku: 'SHIRT-M', qtyDelta: 0, reason: 'x', sourceType: 'a', sourceId: 'b' })).status).toBe('failed');
    const rows = await c.db((db) => db.query<any>("SELECT actor_type, actor_id, balance_after FROM ops_stock_movements WHERE source_type = 'ecommerce_order'"));
    expect(rows).toEqual([{ actor_type: 'agent', actor_id: 'ecommerce', balance_after: 15 }]);
  });
});

describe('Purchasing through Founder approval', () => {
  let c: Client;
  let manager: Client;
  let employee: Client;
  let s: Awaited<ReturnType<typeof seed>>;
  const poCount = () => c.db((db) => db.one<{ n: number }>('SELECT count(*)::int AS n FROM ops_purchase_orders')).then((r) => r.n);
  const outbox = () => c.ok('GET', '/outbox');

  beforeAll(async () => {
    c = await createCompany('Approval Apparel');
    manager = await addUser(c, 'manager', 'Meena Manager');
    employee = await addUser(c, 'employee', 'Arun Staff');
    s = await seed(c);
  });

  it('a manager request stays pending and orders nothing; the Founder approval creates the PO and queues the supplier email', async () => {
    const req = await manager.ok('POST', '/operations/purchase-orders', { supplierId: s.supplier.id, linesText: 'SHIRT-M, 40, 310\nSAREE-01, 5', expectedDate: addDays(today, 7), emailSupplier: true, reason: 'Festival stock' });
    expect(req.executed).toBe(false);
    expect(req.approval.status).toBe('pending');
    expect(req.approval.actionType).toBe('operations.place_purchase_order');
    expect(req.approval.costEstimate).toBe(40 * 310 + 5 * 1500);
    // The Finance budget check was attempted through the orchestration layer; Finance is not loaded here, and the proposal says so.
    expect(req.budgetCheck).toContain('Budget check not available');
    expect(req.approval.summary).toContain('Budget check not available');
    expect(req.approval.risks.join(' ')).toContain('could not be verified');
    const hop = await c.db((db) => db.one<any>("SELECT status, from_department FROM department_requests WHERE to_department = 'finance' AND type = 'budget_check' ORDER BY created_at DESC LIMIT 1"));
    expect(hop).toEqual({ status: 'unsupported', from_department: 'operations' });

    // Nothing was ordered, nothing was sent, no stock moved.
    expect(await poCount()).toBe(0);
    expect(await outbox()).toHaveLength(0);
    const pending = await c.ok('GET', '/operations/purchase-orders');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ status: 'pending_approval', supplier_name: 'Tirupur Knits', total: 19900, line_count: 2 });
    expect((await c.ok('GET', `/operations/purchase-orders/${pending[0].id}`)).lines).toHaveLength(2);
    expect((await manager.post(`/approvals/${req.approval.id}/decision`, { decision: 'approve' })).status).toBe(403);

    const decided = await c.ok('POST', `/approvals/${req.approval.id}/decision`, { decision: 'approve', note: 'Go ahead' });
    expect(decided.status).toBe('executed');
    expect(decided.verified).toBe(true);
    const list = await c.ok('GET', '/operations/purchase-orders');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ status: 'ordered', total: 19900, approval_id: req.approval.id, qty_outstanding: 45, overdue: false });
    expect(list[0].po_number).toMatch(/^PO-\d{8}-0001$/);
    const box = await outbox();
    expect(box).toHaveLength(1);
    expect(box[0]).toMatchObject({ channel: 'email', to_address: 'orders@tirupurknits.example', approval_id: req.approval.id });
    expect(box[0].body).toContain('SHIRT-M');
    await drainJobs();
    expect((await outbox())[0].status).toBe('simulated'); // no SMTP configured in tests: never reported as really delivered
    // Ordering does not change stock; only a goods receipt does.
    expect((await c.ok('GET', `/operations/items/${s.shirt.id}`)).on_hand).toBe(25);
  });

  it('a rejected purchase request changes nothing', async () => {
    const before = { pos: await poCount(), outbox: (await outbox()).length };
    const pr = await employee.ok('POST', '/operations/purchase-requests', { supplierId: s.supplier.id, sku: 'SAREE-01', qty: 10, reason: 'Wedding season', neededBy: addDays(today, 10) });
    expect(pr.status).toBe('requested');
    expect(pr.total).toBe(15000);
    expect((await employee.post(`/operations/purchase-requests/${pr.id}/order`, {})).status).toBe(403);
    const sent = await manager.ok('POST', `/operations/purchase-requests/${pr.id}/order`, { emailSupplier: true });
    expect(sent.executed).toBe(false);
    expect((await c.ok('GET', '/operations/purchase-requests')).find((r: any) => r.id === pr.id).status).toBe('pending_approval');
    expect((await manager.post(`/operations/purchase-requests/${pr.id}/order`, {})).status).toBe(400);

    const decided = await c.ok('POST', `/approvals/${sent.approval.id}/decision`, { decision: 'reject', note: 'Too much stock already' });
    expect(decided.status).toBe('rejected');
    expect(await poCount()).toBe(before.pos);
    expect((await outbox()).length).toBe(before.outbox);
    const row = (await c.ok('GET', '/operations/purchase-requests')).find((r: any) => r.id === pr.id);
    expect(row).toMatchObject({ status: 'rejected', decision_note: 'Too much stock already', purchase_order_id: null });
    expect((await c.ok('GET', '/operations/purchase-orders?status=pending_approval'))).toHaveLength(0);
    expect((await c.ok('GET', `/operations/items/${s.saree.id}`)).on_hand).toBe(4);
  });

  it('an approved purchase request becomes a PO; the Founder acting directly is recorded as an explicit approval', async () => {
    const pr = await employee.ok('POST', '/operations/purchase-requests', { items: [{ sku: 'SAREE-01', qty: 2 }] });
    const sent = await manager.ok('POST', `/operations/purchase-requests/${pr.id}/order`, { supplierId: s.supplier.id });
    await c.ok('POST', `/approvals/${sent.approval.id}/decision`, { decision: 'approve' });
    const row = (await c.ok('GET', '/operations/purchase-requests')).find((r: any) => r.id === pr.id);
    expect(row.status).toBe('ordered');
    expect(row.po_number).toMatch(/^PO-/);

    const direct = await c.ok('POST', '/operations/purchase-orders', { supplierId: s.supplier.id, items: [{ sku: 'SHIRT-M', qty: 1, unitCost: 300 }] });
    expect(direct.executed).toBe(true);
    expect(direct.approval.origin).toBe('founder_direct');
    expect(direct.approval.decidedBy).toBe(c.user.id);
    expect(direct.approval.verification.details).toContain('No message was sent');
  });

  it('refuses invalid orders before anything reaches the Founder', async () => {
    expect((await manager.post('/operations/purchase-orders', { supplierId: s.supplier.id, items: [{ sku: 'GHOST', qty: 1 }] })).body.message).toContain('Unknown SKU');
    expect((await manager.post('/operations/purchase-orders', { supplierId: s.supplier.id, items: [{ sku: 'SHIRT-M', qty: 1 }, { sku: 'shirt-m', qty: 2 }] })).status).toBe(400);
    expect((await manager.post('/operations/purchase-orders', { supplierId: '11111111-1111-4111-8111-111111111111', sku: 'SHIRT-M', qty: 1 })).status).toBe(404);
    expect((await employee.post('/operations/purchase-orders', { supplierId: s.supplier.id, sku: 'SHIRT-M', qty: 1 })).status).toBe(403);
    const noEmail = await c.ok('POST', '/operations/suppliers', { name: 'No Email Traders' });
    expect((await manager.post('/operations/purchase-orders', { supplierId: noEmail.id, sku: 'SHIRT-M', qty: 1, emailSupplier: true })).body.message).toContain('no email');
  });

  it('the database refuses a purchase order row that is not being executed under an approval', async () => {
    const insert = (approvalId: string | null) =>
      c.db((db) => db.exec("INSERT INTO ops_purchase_orders (company_id, approval_id, po_number, supplier_id, supplier_name, total) VALUES ($1, $2, 'PO-FAKE', $3, 'Tirupur Knits', 100)", [c.company.id, approvalId, s.supplier.id]));
    await expect(insert(null)).rejects.toThrow(/founder approval required|null value/);
    const pending = await manager.ok('POST', '/operations/purchase-orders', { supplierId: s.supplier.id, sku: 'SHIRT-M', qty: 3 });
    await expect(insert(pending.approval.id)).rejects.toThrow(/founder approval required/);
    const executed = (await c.ok('GET', '/approvals?status=executed')).items[0];
    await expect(insert(executed.id)).rejects.toThrow(/founder approval required/);
    const po = await c.db((db) => db.one<any>('SELECT id FROM ops_purchase_orders LIMIT 1'));
    await expect(
      c.db((db) => db.exec("INSERT INTO ops_purchase_order_lines (company_id, approval_id, purchase_order_id, item_id, sku, name, qty_ordered, unit_cost) VALUES ($1, $2, $3, $4, 'SHIRT-M', 'x', 1000, 1)", [c.company.id, executed.id, po.id, s.shirt.id])),
    ).rejects.toThrow(/founder approval required/);
    await c.ok('POST', `/approvals/${pending.approval.id}/decision`, { decision: 'reject' });
  });

  it('receives goods partially and fully: stock goes in through the ledger and the expense hand-off to Finance is tolerated when Finance is absent', async () => {
    const po = (await c.ok('GET', '/operations/purchase-orders?status=ordered')).find((p: any) => p.total === 19900);
    const lines = await c.ok('GET', '/operations/purchase-order-lines');
    const shirtLine = lines.find((l: any) => l.purchase_order_id === po.id && l.sku === 'SHIRT-M');
    expect(shirtLine).toMatchObject({ qty_ordered: 40, qty_received: 0, outstanding: 40 });

    const part = await employee.ok('POST', `/operations/purchase-order-lines/${shirtLine.id}/receive`, { qty: 15, note: 'First carton' });
    expect(part).toMatchObject({ status: 'partially_received', totalValue: 15 * 310 });
    expect(part.finance.status).toBe('unavailable');
    expect(part.finance.note).toContain('Finance did not record this expense');
    expect((await c.ok('GET', `/operations/items/${s.shirt.id}`))).toMatchObject({ on_hand: 40, unit_cost: 310 });
    expect((await employee.post(`/operations/purchase-order-lines/${shirtLine.id}/receive`, { qty: 26 })).body.message).toContain('only 25 still outstanding');
    expect((await employee.post(`/operations/purchase-orders/${po.id}/receive`, { lines: [{ sku: 'KURTA-X', qty: 1 }] })).status).toBe(400);
    expect((await manager.post(`/operations/purchase-orders/${po.id}/cancel`, { reason: 'Changed mind' })).status).toBe(409);

    const rest = await employee.ok('POST', `/operations/purchase-orders/${po.id}/receive`, { receiveAll: true });
    expect(rest.status).toBe('received');
    expect(rest.lines.map((l: any) => [l.sku, l.qty])).toEqual([['SAREE-01', 5], ['SHIRT-M', 25]]);
    expect((await c.ok('GET', `/operations/items/${s.shirt.id}`)).on_hand).toBe(65);
    expect((await c.ok('GET', `/operations/items/${s.saree.id}`)).on_hand).toBe(9);
    expect((await employee.post(`/operations/purchase-orders/${po.id}/receive`, { receiveAll: true })).status).toBe(409);

    const detail = await c.ok('GET', `/operations/purchase-orders/${po.id}`);
    expect(detail.status).toBe('received');
    expect(detail.receipts).toHaveLength(2);
    expect(detail.lines.every((l: any) => l.outstanding === 0)).toBe(true);
    const ledger = await c.db((db) => db.query<any>("SELECT source_id, qty_delta FROM ops_stock_movements WHERE source_type = 'ops_goods_receipt' ORDER BY created_at"));
    expect(ledger.map((m) => m.qty_delta).sort((a, b) => a - b)).toEqual([5, 15, 25]);
    expect(new Set(ledger.map((m) => m.source_id)).size).toBe(3);

    // The expense was offered to Finance once per receipt (idempotency key = receipt id) and can be retried later.
    const hops = await c.db((db) => db.query<any>("SELECT status, payload FROM department_requests WHERE to_department = 'finance' AND type = 'record_expense' ORDER BY created_at"));
    expect(hops.map((h) => h.status)).toEqual(['unsupported', 'unsupported']);
    expect(hops[0].payload).toMatchObject({ amount: 4650, sourceType: 'ops_goods_receipt', sourceId: part.receiptId, counterparty: 'Tirupur Knits' });
    const receipts = await c.ok('GET', '/operations/goods-receipts');
    expect(receipts.every((r: any) => r.finance_status === 'unavailable')).toBe(true);
    expect((await manager.ok('POST', `/operations/goods-receipts/${part.receiptId}/post-expense`)).status).toBe('unavailable');

    // An order with nothing received can be marked cancelled (record only).
    const open = (await c.ok('GET', '/operations/purchase-orders?status=ordered'))[0];
    expect((await manager.ok('POST', `/operations/purchase-orders/${open.id}/cancel`, { reason: 'Supplier out of stock' })).status).toBe('cancelled');
  });
});

describe('Processes: checklists, issues and shipments', () => {
  it('runs a daily checklist and records who completed which step when', async () => {
    const c = await createCompany('Checklist Chettinad');
    const employee = await addUser(c, 'employee', 'Opening Staff');
    expect((await employee.post('/operations/checklists', { name: 'x', steps: 'a' })).status).toBe(403);
    const cl = await c.ok('POST', '/operations/checklists', { name: 'Shop opening', frequency: 'daily', steps: '1. Unlock and switch on lights\n2. Count the cash float\n- Check the display' });
    expect(cl.steps.map((x: any) => x.title)).toEqual(['Unlock and switch on lights', 'Count the cash float', 'Check the display']);

    const steps = await employee.ok('GET', '/operations/checklist-steps');
    expect(steps).toHaveLength(3);
    expect(steps.every((x: any) => x.done === false && x.checklist_name === 'Shop opening')).toBe(true);
    const done = await employee.ok('POST', `/operations/checklist-steps/${steps[0].id}/complete`, { note: 'Opened 9:05' });
    expect(done).toMatchObject({ done: true, done_by_name: 'Opening Staff', note: 'Opened 9:05', run_completed: false });
    expect((await employee.post(`/operations/checklist-steps/${steps[0].id}/complete`, {})).status).toBe(409);

    // Not finished yet → the analyzer reports it (and only because a daily checklist exists).
    await c.ok('POST', '/ceo/analyze');
    const insight = (await c.ok('GET', '/ceo/insights')).find((i: any) => i.kind === 'checklist_incomplete');
    expect(insight.detail).toContain('Shop opening: 1 of 3');

    await employee.ok('POST', `/operations/checklist-steps/${steps[1].id}/complete`, {});
    const last = await c.ok('POST', `/operations/checklist-steps/${steps[2].id}/complete`, {});
    expect(last.run_completed).toBe(true);
    const runs = await c.ok('GET', `/operations/checklist-runs?date=${today}`);
    expect(runs[0]).toMatchObject({ checklist_name: 'Shop opening', status: 'completed', done_count: 3, step_count: 3 });
    const run = await c.ok('GET', `/operations/checklist-runs/${runs[0].id}`);
    expect(run.steps.map((x: any) => x.done_by_name)).toEqual(['Opening Staff', 'Opening Staff', 'Test Founder']);
    expect(run.steps.every((x: any) => x.done_at)).toBe(true);
    expect((await c.ok('GET', '/operations/checklists'))[0]).toMatchObject({ today_status: 'completed', today_done: 3, step_count: 3 });
    // Starting the same day again returns the same run; future dates are refused.
    expect((await c.ok('POST', `/operations/checklists/${cl.id}/runs`, {})).id).toBe(runs[0].id);
    expect((await c.post(`/operations/checklists/${cl.id}/runs`, { date: addDays(today, 2) })).status).toBe(400);
  });

  it('logs and resolves issues and tracks shipments by hand', async () => {
    const c = await createCompany('Issue Idlis');
    const employee = await addUser(c, 'employee', 'Floor Staff');
    const issue = await employee.ok('POST', '/operations/issues', { title: 'Freezer not cooling', severity: 'high', category: 'equipment' });
    expect(issue).toMatchObject({ status: 'open', severity: 'high', reported_by_name: 'Floor Staff' });
    await employee.ok('PATCH', `/operations/issues/${issue.id}`, { status: 'in_progress' });
    expect((await employee.post(`/operations/issues/${issue.id}/resolve`, { resolution: '' })).status).toBe(400);
    const resolved = await employee.ok('POST', `/operations/issues/${issue.id}/resolve`, { resolution: 'Technician replaced the compressor relay' });
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolved_at).toBeTruthy();
    expect(await c.ok('GET', '/operations/issues?status=unresolved')).toHaveLength(0);
    expect(await c.ok('GET', '/operations/issues')).toHaveLength(1);

    const ship = await employee.ok('POST', '/operations/shipments', { reference: 'INV-204', partyName: 'Lakshmi Stores', carrier: 'ST Courier', trackingRef: 'ST123', expectedDate: addDays(today, -1) });
    expect(ship.status).toBe('pending');
    let list = await c.ok('GET', '/operations/shipments?status=open');
    expect(list[0]).toMatchObject({ reference: 'INV-204', overdue: true, tracking_ref: 'ST123' });
    await employee.ok('PATCH', `/operations/shipments/${ship.id}`, { status: 'in_transit' });
    const delivered = await employee.ok('PATCH', `/operations/shipments/${ship.id}`, { status: 'delivered' });
    expect(delivered).toMatchObject({ status: 'delivered', shipped_date: today, delivered_date: today });
    list = await c.ok('GET', '/operations/shipments?status=open');
    expect(list).toHaveLength(0);
  });
});

describe('Tenant isolation', () => {
  it('a second company cannot see or touch the first company\'s operations records', async () => {
    const a = await createCompany('Alpha Stores');
    const b = await createCompany('Beta Stores');
    const s = await seed(a);
    const po = await a.ok('POST', '/operations/purchase-orders', { supplierId: s.supplier.id, sku: 'SHIRT-M', qty: 2 });
    const poId = po.approval.executionResult.purchaseOrderId;
    const issue = await a.ok('POST', '/operations/issues', { title: 'Alpha private issue' });

    for (const path of ['/operations/items', '/operations/suppliers', '/operations/movements', '/operations/purchase-orders', '/operations/purchase-order-lines', '/operations/issues', '/operations/goods-receipts']) {
      expect(await b.ok('GET', path), path).toEqual([]);
    }
    expect((await b.get(`/operations/items/${s.shirt.id}`)).status).toBe(404);
    expect((await b.get(`/operations/suppliers/${s.supplier.id}`)).status).toBe(404);
    expect((await b.get(`/operations/purchase-orders/${poId}`)).status).toBe(404);
    expect((await b.post(`/operations/items/${s.shirt.id}/movements`, { direction: 'out', qty: 1, reason: 'theft' })).status).toBe(404);
    expect((await b.request('PATCH', `/operations/items/${s.shirt.id}`, { name: 'Defaced' })).status).toBe(404);
    expect((await b.post(`/operations/purchase-orders/${poId}/receive`, { receiveAll: true })).status).toBe(404);
    expect((await b.post(`/operations/issues/${issue.id}/resolve`, { resolution: 'hijacked' })).status).toBe(404);
    expect((await b.post('/operations/purchase-orders', { supplierId: s.supplier.id, sku: 'SHIRT-M', qty: 1 })).status).toBe(404);
    // The same SKU can exist independently in both companies; the bus only ever reaches the caller's own stock.
    await b.ok('POST', '/operations/items', { sku: 'SHIRT-M', name: 'Beta shirt', openingStock: 2 });
    const level = await b.db((db) => requestDepartment(db, { from: 'ecommerce', to: 'operations', type: 'stock_level', payload: { sku: 'SHIRT-M' } }));
    expect(level.response).toMatchObject({ name: 'Beta shirt', onHand: 2 });
    expect((await a.ok('GET', `/operations/items/${s.shirt.id}`))).toMatchObject({ name: 'Cotton shirt M', on_hand: 25 });
  });
});

describe('AI CEO questions about operations', () => {
  it('says plainly when nothing is recorded', async () => {
    const c = await createCompany('Empty Emporium');
    const low = await c.ok('POST', '/ceo/chat', { message: 'What stock is running low?' });
    expect(low.answer).toContain('No inventory items are recorded');
    expect(low.dataGaps.join(' ')).toContain('Operations → Inventory');
    const worth = await c.ok('POST', '/ceo/chat', { message: 'What is our inventory worth?' });
    expect(worth.answer).toContain('cannot value the stock');
    const pos = await c.ok('POST', '/ceo/chat', { message: 'Which purchase orders are pending?' });
    expect(pos.answer).toContain('no pending purchase orders');
    const ta = await c.ok('POST', '/ceo/chat', { message: 'எந்த சரக்கு குறைவாக உள்ளது?' });
    expect(ta.language).toBe('ta');
    expect(ta.answer).toContain('பதிவு செய்யப்படவில்லை');
  });

  it('answers from the recorded data in English and Tamil, with evidence', async () => {
    const c = await createCompany('Chat Cottons');
    const manager = await addUser(c, 'manager');
    const s = await seed(c);
    await c.ok('POST', `/operations/items/${s.shirt.id}/movements`, { direction: 'out', qty: 20, reason: 'Bulk sale' });

    const low = await c.ok('POST', '/ceo/chat', { message: 'What stock is running low?' });
    expect(low.engine).toBe('rules');
    expect(low.answer).toContain('1 item(s) are running low');
    expect(low.answer).toContain('SHIRT-M — Cotton shirt M: 5 pcs');
    expect(low.answer).not.toContain('SAREE-01');
    expect(low.evidence.some((e: any) => e.verified && e.label.includes('Stock ledger'))).toBe(true);
    expect(low.departmentsConsulted).toContain('operations');
    expect(low.recommendations[0]).toContain('purchase order');

    const worth = await c.ok('POST', '/ceo/chat', { message: 'What is our inventory worth?' });
    expect(worth.answer).toContain('₹7,500');
    expect(worth.answer).toContain('Sarees: ₹6,000');
    const taWorth = await c.ok('POST', '/ceo/chat', { message: 'நமது சரக்கின் மதிப்பு என்ன?' });
    expect(taWorth.language).toBe('ta');
    expect(taWorth.answer).toContain('₹7,500');

    await manager.ok('POST', '/operations/purchase-orders', { supplierId: s.supplier.id, sku: 'SHIRT-M', qty: 40 });
    await c.ok('POST', '/operations/purchase-orders', { supplierId: s.supplier.id, sku: 'SAREE-01', qty: 2, expectedDate: addDays(today, -3) });
    const pos = await c.ok('POST', '/ceo/chat', { message: 'Which purchase orders are pending?' });
    expect(pos.answer).toContain('2 purchase order(s) are pending');
    expect(pos.answer).toContain('Waiting for your approval');
    expect(pos.answer).toMatch(/PO-\d{8}-0001 — Tirupur Knits, ₹3,000.*OVERDUE/);
    const taPos = await c.ok('POST', '/ceo/chat', { message: 'எந்த கொள்முதல் ஆணைகள் நிலுவையில் உள்ளன?' });
    expect(taPos.answer).toContain('2 கொள்முதல் ஆணை(கள்) நிலுவையில் உள்ளன');
    const taLow = await c.ok('POST', '/ceo/chat', { message: 'எந்த சரக்கு குறைவாக உள்ளது?' });
    expect(taLow.answer).toContain('SHIRT-M');
    expect(taLow.answer).not.toContain('ஆர்டரில்'); // the 40 shirts are only proposed, not on order yet
  });
});

describe('Proactive operations insights', () => {
  it('reports low stock with a reorder proposal that waits for the Founder, dead stock and overdue purchase orders', async () => {
    const c = await createCompany('Insight Inventory');
    const s = await seed(c);
    await c.ok('POST', `/operations/items/${s.shirt.id}/movements`, { direction: 'out', qty: 22, reason: 'Festival rush' });
    // No preferred supplier on this one → reported, but no automatic proposal.
    await c.ok('POST', `/operations/items/${s.saree.id}/movements`, { direction: 'out', qty: 3, reason: 'Sold' });
    // Old stock that has not moved for 90 days.
    const old = await c.ok('POST', '/operations/items', { sku: 'WOOL-CAP', name: 'Woollen cap', unitCost: 120 });
    await c.ok('POST', `/operations/items/${old.id}/movements`, { direction: 'in', qty: 30, reason: 'Purchased last season', date: addDays(today, -90) });
    // An order that should have arrived yesterday.
    await c.ok('POST', '/operations/purchase-orders', { supplierId: s.supplier.id, sku: 'WOOL-CAP', qty: 5, expectedDate: addDays(today, -1) });
    const posBefore = (await c.ok('GET', '/operations/purchase-orders')).length;

    const run = await c.ok('POST', '/ceo/analyze');
    expect(run.errors).toEqual([]);
    expect(run.proposals).toBe(1);
    const insights = await c.ok('GET', '/ceo/insights');
    const lows = insights.filter((i: any) => i.kind === 'low_stock');
    expect(lows).toHaveLength(2);
    const withProposal = lows.find((i: any) => i.approval_id);
    expect(withProposal.title).toBe('1 item(s) from Tirupur Knits are running low');
    expect(withProposal.detail).toContain('SHIRT-M Cotton shirt M: 3 pcs on hand, reorder level 10');
    expect(lows.find((i: any) => !i.approval_id).detail).toContain('SAREE-01');

    const approval = (await c.ok('GET', `/approvals/${withProposal.approval_id}`)).approval;
    expect(approval).toMatchObject({ status: 'pending', actionType: 'operations.place_purchase_order', origin: 'ai_proposal', requestedByType: 'agent', costEstimate: 12000 });
    expect(approval.payload.items).toEqual([{ sku: 'SHIRT-M', name: 'Cotton shirt M', qty: 40, unitCost: 300 }]);
    expect(approval.payload.supplierEmail).toBeUndefined();
    expect(approval.summary).toContain('Budget check not available');
    // The proposal ordered nothing.
    expect((await c.ok('GET', '/operations/purchase-orders?status=ordered')).length).toBe(posBefore);

    const dead = insights.find((i: any) => i.kind === 'dead_stock');
    expect(dead.title).toContain('1 item(s) have not moved in 60 days (₹3,600.00 tied up)');
    expect(dead.detail).toContain('WOOL-CAP');
    const overdue = insights.find((i: any) => i.kind === 'overdue_purchase_orders');
    expect(overdue.detail).toContain('1 day(s) late');
    expect(insights.some((i: any) => i.kind === 'checklist_incomplete')).toBe(false); // no daily checklist exists

    // Running again does not repeat findings or stack up proposals.
    const again = await c.ok('POST', '/ceo/analyze');
    expect(again.created).toBe(0);
    expect(again.proposals).toBe(0);

    // The Founder says yes → the order exists; the next analysis has nothing new to propose for it.
    const decided = await c.ok('POST', `/approvals/${withProposal.approval_id}/decision`, { decision: 'approve' });
    expect(decided.status).toBe('executed');
    expect((await c.ok('GET', '/operations/purchase-orders?status=ordered')).length).toBe(posBefore + 1);
    expect((await c.ok('GET', '/outbox'))).toHaveLength(0);
  });

  it('returns no findings when there is no data, and contributes snapshot, dashboard and screens', async () => {
    const c = await createCompany('Blank Bazaar');
    const run = await c.ok('POST', '/ceo/analyze');
    expect(run.created).toBe(0);
    const overview = await c.ok('GET', '/ceo/overview');
    const snap = overview.snapshots.find((x: any) => x.department === 'operations');
    expect(snap.dataGaps[0]).toContain('No inventory items');

    const s = await seed(c);
    await c.ok('POST', `/operations/items/${s.saree.id}/movements`, { direction: 'out', qty: 3, reason: 'Sold' });
    const snap2 = (await c.ok('GET', '/ceo/overview')).snapshots.find((x: any) => x.department === 'operations');
    expect(snap2.metrics.find((m: any) => m.key === 'stock_value')).toMatchObject({ value: 9000, verified: true });
    expect(snap2.metrics.find((m: any) => m.key === 'low_stock').value).toBe(1);

    const dash = await c.ok('GET', '/departments/operations/dashboard');
    expect(dash.kpis.find((k: any) => k.key === 'stock_value').value).toBe(9000);
    expect(dash.charts.map((ch: any) => ch.key)).toEqual(['value_by_category', 'movements', 'po_status']);
    const movesToday = dash.charts[1].data.at(-1);
    expect(movesToday).toMatchObject({ date: today, stock_in: 29, stock_out: 3 });
    expect(dash.charts[1].data).toHaveLength(14);
    expect(dash.tables[0].rows[0].sku).toBe('SAREE-01');
    expect(dash.notices.some((n: any) => n.level === 'limitation')).toBe(true);
    expect(dash.features.some((f: any) => f.status === 'planned')).toBe(true);

    const ui = (await c.ok('GET', '/departments/operations/ui')).ui;
    expect(ui.resources.map((r: any) => r.key)).toEqual(['items', 'movements', 'suppliers', 'purchase_requests', 'purchase_orders', 'receiving', 'goods_receipts', 'checklist_today', 'checklists', 'checklist_runs', 'issues', 'shipments']);
    // Every list screen is backed by a live endpoint.
    for (const r of ui.resources) expect(Array.isArray(await c.ok('GET', r.list.path)), r.key).toBe(true);
    expect(ui.resources.find((r: any) => r.key === 'purchase_orders').create.approval).toBe(true);
  });
});
