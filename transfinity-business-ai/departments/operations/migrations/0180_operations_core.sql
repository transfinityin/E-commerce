-- Operations & Inventory: suppliers, inventory items, append-only stock ledger, purchase
-- requests / purchase orders / goods receipts, checklists, issues log and shipment tracking.
-- No barcode, warehouse or carrier system is connected: every row is entered by a person,
-- imported from CSV, or written by the approval engine.

-- ------------------------------------------------------------------ suppliers
CREATE TABLE ops_suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  contact_name text,
  email text,
  phone text,
  address text,
  lead_time_days int CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
  rating int CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
  rating_notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ops_suppliers_name ON ops_suppliers (company_id, lower(name));
CREATE TRIGGER ops_suppliers_touch BEFORE UPDATE ON ops_suppliers FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('ops_suppliers');

-- ------------------------------------------------------------------ inventory items
CREATE TABLE ops_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sku text NOT NULL,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'General',
  unit text NOT NULL DEFAULT 'pcs',
  on_hand numeric(14,3) NOT NULL DEFAULT 0,
  reorder_level numeric(14,3) NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  reorder_qty numeric(14,3) NOT NULL DEFAULT 0 CHECK (reorder_qty >= 0),
  unit_cost numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  location text,
  preferred_supplier_id uuid REFERENCES ops_suppliers(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  last_movement_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, sku)
);
CREATE INDEX ops_items_company ON ops_items (company_id, status);
CREATE TRIGGER ops_items_touch BEFORE UPDATE ON ops_items FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- A new item always starts at zero; opening stock is a ledger entry like any other.
CREATE FUNCTION app.ops_item_starts_empty() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.on_hand := 0;
  NEW.last_movement_at := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER ops_items_start_empty BEFORE INSERT ON ops_items FOR EACH ROW EXECUTE FUNCTION app.ops_item_starts_empty();

-- The tenant role may read and create items and edit descriptive columns, but it has NO
-- update privilege on on_hand / last_movement_at: those change only through the ledger below.
SELECT app.enable_tenant_rls('ops_items', 'SELECT, INSERT');
GRANT UPDATE (name, category, unit, reorder_level, reorder_qty, unit_cost, location, preferred_supplier_id, status, updated_at) ON ops_items TO tf_tenant;

-- ------------------------------------------------------------------ stock ledger (append-only)
CREATE TABLE ops_stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES ops_items(id),
  direction text NOT NULL CHECK (direction IN ('in', 'out', 'adjust')),
  qty_delta numeric(14,3) NOT NULL,
  qty numeric(14,3) GENERATED ALWAYS AS (abs(qty_delta)) STORED,
  balance_after numeric(14,3) NOT NULL DEFAULT 0,
  reason text NOT NULL,
  source_type text,
  source_id text,
  unit_cost numeric(14,2),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL DEFAULT 'user' CHECK (actor_type IN ('user', 'agent', 'system')),
  actor_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((direction = 'in' AND qty_delta > 0) OR (direction = 'out' AND qty_delta < 0) OR (direction = 'adjust' AND qty_delta <> 0)),
  CHECK ((source_type IS NULL) = (source_id IS NULL))
);
CREATE INDEX ops_movements_item ON ops_stock_movements (company_id, item_id, created_at DESC);
CREATE INDEX ops_movements_time ON ops_stock_movements (company_id, occurred_at DESC);
-- Idempotency: one movement per item per originating record.
CREATE UNIQUE INDEX ops_movements_source ON ops_stock_movements (company_id, item_id, source_type, source_id) WHERE source_type IS NOT NULL;

-- THE ledger function. BEFORE INSERT locks the item and stamps the resulting balance;
-- AFTER INSERT (only when the row really was inserted) writes that balance to the item.
CREATE FUNCTION app.ops_ledger_balance() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
DECLARE cur numeric;
BEGIN
  SELECT on_hand INTO cur FROM ops_items WHERE id = NEW.item_id AND company_id = NEW.company_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stock ledger: item % does not belong to this company', NEW.item_id;
  END IF;
  NEW.balance_after := cur + NEW.qty_delta;
  RETURN NEW;
END $$;
CREATE FUNCTION app.ops_ledger_apply() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
BEGIN
  UPDATE ops_items
     SET on_hand = NEW.balance_after,
         last_movement_at = GREATEST(coalesce(last_movement_at, NEW.occurred_at), NEW.occurred_at)
   WHERE id = NEW.item_id AND company_id = NEW.company_id;
  RETURN NULL;
END $$;
CREATE TRIGGER ops_movements_balance BEFORE INSERT ON ops_stock_movements FOR EACH ROW EXECUTE FUNCTION app.ops_ledger_balance();
CREATE TRIGGER ops_movements_apply AFTER INSERT ON ops_stock_movements FOR EACH ROW EXECUTE FUNCTION app.ops_ledger_apply();
SELECT app.enable_tenant_rls('ops_stock_movements', 'SELECT, INSERT');

-- ------------------------------------------------------------------ purchase requests (internal requisitions)
CREATE TABLE ops_purchase_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  supplier_id uuid REFERENCES ops_suppliers(id) ON DELETE SET NULL,
  reason text NOT NULL DEFAULT '',
  needed_by date,
  items jsonb NOT NULL,
  total numeric(14,2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'pending_approval', 'ordered', 'rejected', 'cancelled')),
  approval_id uuid REFERENCES approvals(id),
  purchase_order_id uuid,
  decision_note text,
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  requested_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_purchase_requests_company ON ops_purchase_requests (company_id, status, created_at DESC);
CREATE TRIGGER ops_purchase_requests_touch BEFORE UPDATE ON ops_purchase_requests FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('ops_purchase_requests');

-- ------------------------------------------------------------------ purchase orders (rows ARE a consequential action)
CREATE TABLE ops_purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  po_number text NOT NULL,
  supplier_id uuid NOT NULL REFERENCES ops_suppliers(id),
  supplier_name text NOT NULL,
  purchase_request_id uuid REFERENCES ops_purchase_requests(id) ON DELETE SET NULL,
  total numeric(14,2) NOT NULL CHECK (total > 0),
  status text NOT NULL DEFAULT 'ordered' CHECK (status IN ('ordered', 'partially_received', 'received', 'cancelled')),
  expected_date date,
  notes text NOT NULL DEFAULT '',
  supplier_message_id uuid,
  ordered_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, po_number)
);
CREATE INDEX ops_purchase_orders_company ON ops_purchase_orders (company_id, status, ordered_at DESC);
CREATE TRIGGER ops_purchase_orders_touch BEFORE UPDATE ON ops_purchase_orders FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER ops_purchase_orders_requires_approval BEFORE INSERT ON ops_purchase_orders
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('ops_purchase_orders', 'SELECT, INSERT, UPDATE');

CREATE TABLE ops_purchase_order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  purchase_order_id uuid NOT NULL REFERENCES ops_purchase_orders(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES ops_items(id),
  sku text NOT NULL,
  name text NOT NULL,
  qty_ordered numeric(14,3) NOT NULL CHECK (qty_ordered > 0),
  qty_received numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  unit_cost numeric(14,2) NOT NULL CHECK (unit_cost >= 0),
  CHECK (qty_received <= qty_ordered)
);
CREATE INDEX ops_po_lines_po ON ops_purchase_order_lines (company_id, purchase_order_id);
CREATE INDEX ops_po_lines_item ON ops_purchase_order_lines (company_id, item_id);
CREATE TRIGGER ops_po_lines_requires_approval BEFORE INSERT ON ops_purchase_order_lines
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('ops_purchase_order_lines', 'SELECT, INSERT, UPDATE');

-- ------------------------------------------------------------------ goods receipts
CREATE TABLE ops_goods_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  purchase_order_id uuid NOT NULL REFERENCES ops_purchase_orders(id) ON DELETE CASCADE,
  received_date date NOT NULL,
  lines jsonb NOT NULL,
  total_value numeric(14,2) NOT NULL DEFAULT 0,
  note text NOT NULL DEFAULT '',
  finance_status text NOT NULL DEFAULT 'not_sent' CHECK (finance_status IN ('not_sent', 'recorded', 'unavailable', 'failed')),
  finance_transaction_id text,
  finance_note text,
  received_by uuid REFERENCES users(id) ON DELETE SET NULL,
  received_by_name text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_goods_receipts_po ON ops_goods_receipts (company_id, purchase_order_id);
SELECT app.enable_tenant_rls('ops_goods_receipts', 'SELECT, INSERT, UPDATE');

-- ------------------------------------------------------------------ checklists (SOP templates and runs)
CREATE TABLE ops_checklists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  frequency text NOT NULL DEFAULT 'daily' CHECK (frequency IN ('daily', 'weekly', 'adhoc')),
  steps jsonb NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_checklists_company ON ops_checklists (company_id, is_active);
CREATE TRIGGER ops_checklists_touch BEFORE UPDATE ON ops_checklists FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('ops_checklists');

CREATE TABLE ops_checklist_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  checklist_id uuid NOT NULL REFERENCES ops_checklists(id) ON DELETE CASCADE,
  checklist_name text NOT NULL,
  run_date date NOT NULL,
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed')),
  started_by uuid REFERENCES users(id) ON DELETE SET NULL,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, checklist_id, run_date)
);
SELECT app.enable_tenant_rls('ops_checklist_runs');

CREATE TABLE ops_checklist_run_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES ops_checklist_runs(id) ON DELETE CASCADE,
  position int NOT NULL,
  title text NOT NULL,
  done boolean NOT NULL DEFAULT false,
  done_by uuid REFERENCES users(id) ON DELETE SET NULL,
  done_by_name text,
  done_at timestamptz,
  note text,
  UNIQUE (run_id, position)
);
CREATE INDEX ops_checklist_run_steps_run ON ops_checklist_run_steps (company_id, run_id);
SELECT app.enable_tenant_rls('ops_checklist_run_steps');

-- ------------------------------------------------------------------ operational issues log
CREATE TABLE ops_issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT 'general',
  severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved')),
  related_sku text,
  resolution text,
  resolved_at timestamptz,
  reported_by_type text NOT NULL DEFAULT 'user',
  reported_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reported_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_issues_company ON ops_issues (company_id, status, created_at DESC);
CREATE TRIGGER ops_issues_touch BEFORE UPDATE ON ops_issues FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('ops_issues');

-- ------------------------------------------------------------------ shipment / delivery tracking (manual statuses)
CREATE TABLE ops_shipments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  direction text NOT NULL DEFAULT 'outbound' CHECK (direction IN ('inbound', 'outbound')),
  reference text NOT NULL,
  party_name text,
  carrier text,
  tracking_ref text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_transit', 'delivered', 'delayed', 'returned', 'cancelled')),
  expected_date date,
  shipped_date date,
  delivered_date date,
  purchase_order_id uuid REFERENCES ops_purchase_orders(id) ON DELETE SET NULL,
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_shipments_company ON ops_shipments (company_id, status, expected_date);
CREATE TRIGGER ops_shipments_touch BEFORE UPDATE ON ops_shipments FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('ops_shipments');
