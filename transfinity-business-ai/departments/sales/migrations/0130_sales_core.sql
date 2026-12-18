-- =====================================================================
-- SALES — price list, recorded sales, deals pipeline, targets, quotations
-- Recording a sale that already happened is bookkeeping. Changing a price,
-- giving a discount above the threshold, changing that threshold and sending
-- a quotation are consequential: the database itself refuses those writes
-- unless the Founder approval they reference is currently being executed.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Settings (discount policy) and document counters
-- ---------------------------------------------------------------------
CREATE TABLE sales_settings (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  discount_threshold_pct numeric(5,2) NOT NULL DEFAULT 10 CHECK (discount_threshold_pct >= 0 AND discount_threshold_pct <= 100),
  policy_approval_id uuid REFERENCES approvals(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER sales_settings_touch BEFORE UPDATE ON sales_settings FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

CREATE OR REPLACE FUNCTION sales_settings_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.discount_threshold_pct <> 10)
     OR (TG_OP = 'UPDATE' AND NEW.discount_threshold_pct IS DISTINCT FROM OLD.discount_threshold_pct) THEN
    SELECT status INTO st FROM approvals WHERE id = NEW.policy_approval_id AND company_id = NEW.company_id;
    IF st IS DISTINCT FROM 'executing' THEN
      RAISE EXCEPTION 'founder approval required: the discount threshold can only change while its approval is executing';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_settings_requires_approval BEFORE INSERT OR UPDATE ON sales_settings
  FOR EACH ROW EXECUTE FUNCTION sales_settings_guard();
SELECT app.enable_tenant_rls('sales_settings', 'SELECT, INSERT, UPDATE');

CREATE TABLE sales_counters (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind text NOT NULL,
  value bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, kind)
);
SELECT app.enable_tenant_rls('sales_counters', 'SELECT, INSERT, UPDATE');

-- ---------------------------------------------------------------------
-- Products / price list
-- ---------------------------------------------------------------------
CREATE TABLE sales_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sku text,
  name text NOT NULL,
  category text,
  unit text NOT NULL DEFAULT 'unit',
  unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  tax_rate numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  active boolean NOT NULL DEFAULT true,
  price_approval_id uuid REFERENCES approvals(id),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sales_products_name ON sales_products (company_id, lower(name));
CREATE UNIQUE INDEX sales_products_sku ON sales_products (company_id, lower(sku)) WHERE sku IS NOT NULL;
CREATE TRIGGER sales_products_touch BEFORE UPDATE ON sales_products FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- A price (or tax rate) of an existing product can only change under an executing approval.
CREATE OR REPLACE FUNCTION sales_price_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  IF NEW.unit_price IS DISTINCT FROM OLD.unit_price OR NEW.tax_rate IS DISTINCT FROM OLD.tax_rate THEN
    SELECT status INTO st FROM approvals WHERE id = NEW.price_approval_id AND company_id = NEW.company_id;
    IF st IS DISTINCT FROM 'executing' THEN
      RAISE EXCEPTION 'founder approval required: a product price can only change while its approval is executing';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_products_price_requires_approval BEFORE UPDATE ON sales_products
  FOR EACH ROW EXECUTE FUNCTION sales_price_guard();
SELECT app.enable_tenant_rls('sales_products');

-- Every approved price change is a row here (append-only, approval-gated).
CREATE TABLE sales_price_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  product_id uuid NOT NULL REFERENCES sales_products(id) ON DELETE CASCADE,
  old_price numeric(14,2) NOT NULL,
  new_price numeric(14,2) NOT NULL,
  old_tax_rate numeric(5,2) NOT NULL,
  new_tax_rate numeric(5,2) NOT NULL,
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sales_price_changes_product ON sales_price_changes (company_id, product_id, created_at DESC);
CREATE TRIGGER sales_price_changes_requires_approval BEFORE INSERT ON sales_price_changes
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('sales_price_changes', 'SELECT, INSERT');

-- ---------------------------------------------------------------------
-- Recorded sales (orders and quick daily totals)
-- ---------------------------------------------------------------------
CREATE TABLE sales_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  order_no text NOT NULL,
  entry_type text NOT NULL DEFAULT 'order' CHECK (entry_type IN ('order', 'daily_total')),
  sale_date date NOT NULL,
  channel text NOT NULL,
  customer_name text,
  customer_phone text,
  customer_email text,
  bill_count int NOT NULL DEFAULT 1 CHECK (bill_count >= 1),
  subtotal numeric(14,2) NOT NULL DEFAULT 0,
  discount_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  tax_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  total numeric(14,2) NOT NULL CHECK (total >= 0),
  payment_status text NOT NULL DEFAULT 'paid' CHECK (payment_status IN ('paid', 'unpaid', 'partial')),
  payment_method text,
  notes text,
  status text NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'void')),
  void_reason text,
  source_type text NOT NULL DEFAULT 'manual',
  source_id text,
  finance_status text NOT NULL DEFAULT 'not_posted' CHECK (finance_status IN ('not_posted', 'posted', 'unavailable', 'failed')),
  finance_ref text,
  finance_note text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, order_no)
);
CREATE UNIQUE INDEX sales_orders_source ON sales_orders (company_id, source_type, source_id) WHERE source_id IS NOT NULL;
CREATE INDEX sales_orders_date ON sales_orders (company_id, sale_date);
CREATE TRIGGER sales_orders_touch BEFORE UPDATE ON sales_orders FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('sales_orders');

CREATE TABLE sales_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  product_id uuid REFERENCES sales_products(id) ON DELETE SET NULL,
  name text NOT NULL,
  qty numeric(14,3) NOT NULL CHECK (qty > 0),
  unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  line_total numeric(14,2) NOT NULL
);
CREATE INDEX sales_order_items_order ON sales_order_items (company_id, order_id);
SELECT app.enable_tenant_rls('sales_order_items');

-- ---------------------------------------------------------------------
-- Deals pipeline
-- ---------------------------------------------------------------------
CREATE TABLE sales_deals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  title text NOT NULL,
  customer_name text NOT NULL,
  customer_email text,
  customer_phone text,
  stage text NOT NULL DEFAULT 'lead_in' CHECK (stage IN ('lead_in', 'qualified', 'proposal', 'negotiation', 'won', 'lost')),
  value numeric(14,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  expected_close date,
  owner_id uuid REFERENCES users(id) ON DELETE SET NULL,
  next_step text,
  loss_reason text,
  source_type text NOT NULL DEFAULT 'manual',
  source_id text,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sales_deals_source ON sales_deals (company_id, source_type, source_id) WHERE source_id IS NOT NULL;
CREATE INDEX sales_deals_stage ON sales_deals (company_id, stage);
CREATE TRIGGER sales_deals_touch BEFORE UPDATE ON sales_deals FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('sales_deals');

CREATE TABLE sales_deal_activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  deal_id uuid NOT NULL REFERENCES sales_deals(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'note' CHECK (kind IN ('note', 'call', 'meeting', 'stage_change', 'system')),
  note text NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sales_deal_activities_deal ON sales_deal_activities (company_id, deal_id, created_at);
SELECT app.enable_tenant_rls('sales_deal_activities', 'SELECT, INSERT');

-- ---------------------------------------------------------------------
-- Monthly targets
-- ---------------------------------------------------------------------
CREATE TABLE sales_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  target_amount numeric(14,2) NOT NULL CHECK (target_amount > 0),
  notes text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, month)
);
CREATE TRIGGER sales_targets_touch BEFORE UPDATE ON sales_targets FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('sales_targets');

-- ---------------------------------------------------------------------
-- Quotations
-- ---------------------------------------------------------------------
CREATE TABLE sales_quotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  quote_no text NOT NULL,
  deal_id uuid REFERENCES sales_deals(id) ON DELETE SET NULL,
  customer_name text NOT NULL,
  customer_email text,
  customer_phone text,
  items jsonb NOT NULL DEFAULT '[]',
  subtotal numeric(14,2) NOT NULL DEFAULT 0,
  discount_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_pct >= 0 AND discount_pct <= 100),
  discount_amount numeric(14,2) NOT NULL DEFAULT 0,
  tax_amount numeric(14,2) NOT NULL DEFAULT 0,
  total numeric(14,2) NOT NULL DEFAULT 0,
  valid_until date,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'accepted', 'declined')),
  notes text,
  discount_approval_id uuid REFERENCES approvals(id),
  sent_approval_id uuid REFERENCES approvals(id),
  sent_channel text,
  sent_to text,
  sent_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, quote_no)
);
CREATE INDEX sales_quotations_company ON sales_quotations (company_id, created_at DESC);
CREATE TRIGGER sales_quotations_touch BEFORE UPDATE ON sales_quotations FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- A discount above the company threshold, and the transition to "sent", need an executing approval.
CREATE OR REPLACE FUNCTION sales_quotation_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE st text; threshold numeric;
BEGIN
  IF TG_OP = 'INSERT' OR NEW.discount_pct IS DISTINCT FROM OLD.discount_pct THEN
    SELECT discount_threshold_pct INTO threshold FROM sales_settings WHERE company_id = NEW.company_id;
    IF NEW.discount_pct > coalesce(threshold, 10) THEN
      SELECT status INTO st FROM approvals WHERE id = NEW.discount_approval_id AND company_id = NEW.company_id;
      IF st IS DISTINCT FROM 'executing' THEN
        RAISE EXCEPTION 'founder approval required: a discount above the threshold can only be applied while its approval is executing';
      END IF;
    END IF;
  END IF;
  IF NEW.status = 'sent' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'sent' OR NEW.sent_at IS DISTINCT FROM OLD.sent_at) THEN
    st := NULL;
    SELECT status INTO st FROM approvals WHERE id = NEW.sent_approval_id AND company_id = NEW.company_id;
    IF st IS DISTINCT FROM 'executing' THEN
      RAISE EXCEPTION 'founder approval required: a quotation can only be marked sent while its approval is executing';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_quotations_requires_approval BEFORE INSERT OR UPDATE ON sales_quotations
  FOR EACH ROW EXECUTE FUNCTION sales_quotation_guard();
SELECT app.enable_tenant_rls('sales_quotations');
