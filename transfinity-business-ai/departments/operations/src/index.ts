import { round2 } from '@transfinity/shared';
import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';
import { actions, analyzers, intents, requests, snapshot, tools } from './agent';
import { listPurchaseOrders } from './purchasing';
import { lowStock, stockValuation } from './service';
import { routes } from './routes';
import { ui } from './ui';

/**
 * Operations & Inventory.
 * Owns the stock ledger, suppliers, purchasing (purchase orders only through Founder approval),
 * goods receipts, checklists, the issues log and manual shipment tracking.
 */
export const operationsDepartment: DepartmentModule = {
  id: 'operations',
  name: 'Operations & Inventory',
  description: 'Stock ledger and valuation, suppliers, purchase orders with Founder approval, goods receipts, daily checklists, issues and shipment tracking.',
  features: [
    { name: 'Inventory items with an append-only stock ledger (stock changes only through ledger entries)', status: 'working' },
    { name: 'CSV import of items, opening stock and stock counts', status: 'working' },
    { name: 'Stock valuation', status: 'working', note: 'Quantity on hand × last recorded unit cost. FIFO / weighted-average costing is not implemented.' },
    { name: 'Suppliers (contact, lead time, rating notes)', status: 'working' },
    { name: 'Purchase requests and purchase orders through Founder approval, with a Finance budget check in the proposal', status: 'working', note: 'When Finance is not installed or cannot answer, the proposal says affordability is unknown.' },
    { name: 'Purchase order email to the supplier', status: 'partial', note: 'Queued in the outbox only after approval. Without SMTP credentials delivery is simulated and marked as such.' },
    { name: 'Goods receipt (partial allowed) with stock-in and expense hand-off to Finance', status: 'working', note: 'If Finance does not accept the expense the receipt is flagged and can be retried.' },
    { name: 'Checklist / SOP templates and daily runs (who completed which step when)', status: 'working' },
    { name: 'Operational issues log', status: 'working' },
    { name: 'Shipment and delivery tracking', status: 'partial', note: 'Statuses are entered by staff. No carrier or courier tracking API is connected.' },
    { name: 'Stock requests from other departments (stock_level, adjust_stock) through the orchestration layer', status: 'working' },
    { name: 'Low stock, dead stock, overdue purchase order and checklist insights', status: 'working' },
    { name: 'Barcode scanning, multi-warehouse stock and batch/expiry tracking', status: 'planned' },
  ],
  tools,
  intents,
  actions,
  analyzers,
  requests,
  snapshot,
  ui,
  routes,
  async dashboard(db, company) {
    const d = emptyDashboard('operations');
    const v = await stockValuation(db);
    const low = await lowStock(db, 10);
    const pos = await listPurchaseOrders(db, company.today, { status: 'open' });
    const c = await db.one<any>(
      `SELECT (SELECT count(*)::int FROM ops_issues WHERE status <> 'resolved') AS open_issues,
              (SELECT count(*)::int FROM ops_shipments WHERE status IN ('pending', 'in_transit', 'delayed')) AS open_shipments,
              (SELECT count(*)::int FROM ops_items i WHERE i.status = 'active' AND ((i.reorder_level > 0 AND i.on_hand <= i.reorder_level) OR i.on_hand < 0)) AS low`,
    );
    d.kpis = [
      { key: 'stock_value', label: 'Stock value', value: v.total, unit: company.currency, hint: 'On hand × last recorded unit cost', verified: true },
      { key: 'items', label: 'Inventory items', value: v.items, verified: true },
      { key: 'low_stock', label: 'Items running low', value: c.low, verified: true },
      { key: 'pending_approval', label: 'Purchase orders awaiting approval', value: pos.filter((p) => p.status === 'pending_approval').length, verified: true },
      { key: 'open_pos', label: 'Purchase orders awaiting delivery', value: pos.filter((p) => p.status !== 'pending_approval').length, hint: `${pos.filter((p) => p.overdue).length} overdue`, verified: true },
      { key: 'open_po_value', label: 'Value on order', value: round2(pos.filter((p) => p.status !== 'pending_approval').reduce((s, p) => s + p.total, 0)), unit: company.currency, verified: true },
      { key: 'open_issues', label: 'Unresolved issues', value: c.open_issues, verified: true },
      { key: 'open_shipments', label: 'Open shipments', value: c.open_shipments, verified: true },
    ];
    const moves = await db.query<any>(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
              COALESCE(sum(m.qty_delta) FILTER (WHERE m.qty_delta > 0), 0) AS stock_in,
              COALESCE(-sum(m.qty_delta) FILTER (WHERE m.qty_delta < 0), 0) AS stock_out
       FROM generate_series($1::date - 13, $1::date, interval '1 day') AS d(day)
       LEFT JOIN ops_stock_movements m ON (m.occurred_at AT TIME ZONE $2)::date = d.day::date
       GROUP BY d.day ORDER BY d.day`,
      [company.today, company.timezone],
    );
    const poStatus = await db.query<any>('SELECT status, count(*)::int AS orders FROM ops_purchase_orders GROUP BY status ORDER BY status');
    d.charts = [
      { key: 'value_by_category', title: 'Stock value by category', type: 'bar', xKey: 'category', series: [{ key: 'value', label: `Value (${company.currency})` }], data: v.byCategory.map((b) => ({ category: b.category, value: b.value })) },
      { key: 'movements', title: 'Stock in and out — last 14 days (units)', type: 'line', xKey: 'date', series: [{ key: 'stock_in', label: 'In' }, { key: 'stock_out', label: 'Out' }], data: moves },
      { key: 'po_status', title: 'Purchase orders by status', type: 'pie', xKey: 'status', series: [{ key: 'orders', label: 'Orders' }], data: poStatus },
    ];
    d.tables = [
      {
        key: 'low_stock',
        title: 'Running low',
        columns: [{ key: 'sku', label: 'SKU' }, { key: 'name', label: 'Item' }, { key: 'on_hand', label: 'On hand' }, { key: 'reorder_level', label: 'Reorder level' }, { key: 'on_order', label: 'On order' }, { key: 'preferred_supplier', label: 'Preferred supplier' }],
        rows: low.items,
        emptyText: v.items === 0 ? 'No inventory items recorded yet.' : 'Nothing is at or below its reorder level.',
      },
      {
        key: 'open_pos',
        title: 'Purchase orders in progress',
        columns: [{ key: 'po_number', label: 'PO' }, { key: 'supplier_name', label: 'Supplier' }, { key: 'total', label: 'Total' }, { key: 'status', label: 'Status' }, { key: 'expected_date', label: 'Expected' }],
        rows: pos,
        emptyText: 'No purchase orders are waiting for approval or delivery.',
      },
    ];
    if (v.items === 0) d.notices.push({ level: 'info', text: 'No inventory items yet. Add them in Inventory or import a CSV (sku, name, category, unit, reorder_level, reorder_qty, unit_cost, opening_stock).' });
    if (v.uncosted > 0) d.notices.push({ level: 'warning', text: `${v.uncosted} item(s) in stock have no unit cost and count as zero in the stock value.` });
    d.notices.push({ level: 'limitation', text: 'Stock is valued at the last recorded unit cost (no FIFO / weighted average). Shipment statuses are entered by staff — no carrier, barcode or warehouse system is connected.' });
    return d;
  },
};

export default operationsDepartment;
