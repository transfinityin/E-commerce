-- Finance & Accounting: ledger, accounts, budgets, invoices, bills, payment and refund queues.
--
-- Conventions
--   amount      total amount of the transaction INCLUDING any tax (the cash that moved)
--   tax_amount  the tax portion contained in amount (0 when unknown / not applicable)
--   verified    true = a recorded fact; false = provisional (awaiting confirmation or human review)
--   pnl_class   operating | direct (cost of goods) | non_pnl (cash movement that is not profit or loss,
--               e.g. settling collected tax, owner capital)

CREATE TABLE fin_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  type text NOT NULL DEFAULT 'bank' CHECK (type IN ('cash', 'bank', 'wallet', 'other')),
  opening_balance numeric(14,2) NOT NULL DEFAULT 0,
  opening_date date,
  archived boolean NOT NULL DEFAULT false,
  notes text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX fin_accounts_name ON fin_accounts (company_id, lower(name));
CREATE TRIGGER fin_accounts_touch BEFORE UPDATE ON fin_accounts FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('fin_accounts');

CREATE TABLE fin_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('income', 'expense')),
  txn_date date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount <> 0),
  tax_amount numeric(14,2) NOT NULL DEFAULT 0,
  category text NOT NULL DEFAULT 'Uncategorised',
  pnl_class text NOT NULL DEFAULT 'operating' CHECK (pnl_class IN ('operating', 'direct', 'non_pnl')),
  description text NOT NULL DEFAULT '',
  counterparty text,
  payment_method text,
  account_id uuid REFERENCES fin_accounts(id) ON DELETE SET NULL,
  source_type text NOT NULL DEFAULT 'manual',
  source_id text,
  verified boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'void')),
  void_reason text,
  voided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  voided_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fin_transactions_company_date ON fin_transactions (company_id, txn_date);
CREATE INDEX fin_transactions_company_category ON fin_transactions (company_id, type, category);
-- One ledger entry per source record: makes posting from other departments idempotent.
CREATE UNIQUE INDEX fin_transactions_source ON fin_transactions (company_id, source_type, source_id) WHERE source_id IS NOT NULL;
CREATE TRIGGER fin_transactions_touch BEFORE UPDATE ON fin_transactions FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
-- No DELETE: entries are voided, never removed.
SELECT app.enable_tenant_rls('fin_transactions', 'SELECT, INSERT, UPDATE');

-- Budgets are changed only through the approved action finance.set_budget.
CREATE TABLE fin_budgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  category text NOT NULL,
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  amount numeric(14,2) NOT NULL CHECK (amount >= 0),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, category, month)
);
CREATE TRIGGER fin_budgets_touch BEFORE UPDATE ON fin_budgets FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER fin_budgets_requires_approval BEFORE INSERT OR UPDATE ON fin_budgets
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('fin_budgets', 'SELECT, INSERT, UPDATE');

CREATE TABLE fin_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  number text NOT NULL,
  customer_name text NOT NULL,
  customer_email text,
  customer_phone text,
  customer_tax_id text,
  issue_date date NOT NULL,
  due_date date NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'paid', 'void')),
  category text NOT NULL DEFAULT 'Sales',
  subtotal numeric(14,2) NOT NULL DEFAULT 0,
  tax_total numeric(14,2) NOT NULL DEFAULT 0,
  total numeric(14,2) NOT NULL DEFAULT 0,
  notes text,
  sent_at timestamptz,
  sent_via text,
  paid_date date,
  payment_method text,
  transaction_id uuid REFERENCES fin_transactions(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX fin_invoices_company_status ON fin_invoices (company_id, status, due_date);
CREATE TRIGGER fin_invoices_touch BEFORE UPDATE ON fin_invoices FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('fin_invoices', 'SELECT, INSERT, UPDATE');

CREATE TABLE fin_invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES fin_invoices(id) ON DELETE CASCADE,
  position int NOT NULL DEFAULT 0,
  description text NOT NULL,
  qty numeric(14,3) NOT NULL DEFAULT 1 CHECK (qty > 0),
  unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  tax_rate numeric(6,3) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  amount numeric(14,2) NOT NULL,
  tax_amount numeric(14,2) NOT NULL DEFAULT 0
);
CREATE INDEX fin_invoice_items_invoice ON fin_invoice_items (invoice_id, position);
SELECT app.enable_tenant_rls('fin_invoice_items');

CREATE TABLE fin_bills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  vendor_name text NOT NULL,
  bill_number text,
  bill_date date NOT NULL,
  due_date date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  tax_amount numeric(14,2) NOT NULL DEFAULT 0,
  category text NOT NULL DEFAULT 'Uncategorised',
  pnl_class text NOT NULL DEFAULT 'operating' CHECK (pnl_class IN ('operating', 'direct', 'non_pnl')),
  description text NOT NULL DEFAULT '',
  -- unpaid → pending_approval → payment_approved (Founder said yes; pay from the bank) → paid (confirmed with a reference)
  status text NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'pending_approval', 'payment_approved', 'paid', 'void')),
  payment_approval_id uuid REFERENCES approvals(id),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fin_bills_company_status ON fin_bills (company_id, status, due_date);
CREATE TRIGGER fin_bills_touch BEFORE UPDATE ON fin_bills FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('fin_bills', 'SELECT, INSERT, UPDATE');

-- A payment row exists only because a Founder approved exactly that payment.
CREATE TABLE fin_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  bill_id uuid REFERENCES fin_bills(id) ON DELETE SET NULL,
  payee text NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  tax_amount numeric(14,2) NOT NULL DEFAULT 0,
  category text NOT NULL DEFAULT 'Uncategorised',
  pnl_class text NOT NULL DEFAULT 'operating' CHECK (pnl_class IN ('operating', 'direct', 'non_pnl')),
  description text NOT NULL DEFAULT '',
  method text,
  account_id uuid REFERENCES fin_accounts(id) ON DELETE SET NULL,
  source_type text,
  source_id text,
  -- approved = authorised, to be paid from the bank by a person; confirmed = paid, reference recorded; cancelled = not paid
  status text NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'confirmed', 'cancelled')),
  reference text,
  paid_date date,
  confirmed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at timestamptz,
  transaction_id uuid REFERENCES fin_transactions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (approval_id)
);
CREATE INDEX fin_payments_company ON fin_payments (company_id, status);
CREATE TRIGGER fin_payments_touch BEFORE UPDATE ON fin_payments FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER fin_payments_requires_approval BEFORE INSERT ON fin_payments
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('fin_payments', 'SELECT, INSERT, UPDATE');

CREATE TABLE fin_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  tax_amount numeric(14,2) NOT NULL DEFAULT 0,
  reason text NOT NULL,
  customer_name text,
  source_type text,
  source_id text,
  method text,
  account_id uuid REFERENCES fin_accounts(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'confirmed', 'cancelled')),
  reference text,
  refund_date date,
  confirmed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at timestamptz,
  transaction_id uuid REFERENCES fin_transactions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (approval_id)
);
CREATE INDEX fin_refunds_company ON fin_refunds (company_id, status);
CREATE TRIGGER fin_refunds_touch BEFORE UPDATE ON fin_refunds FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER fin_refunds_requires_approval BEFORE INSERT ON fin_refunds
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('fin_refunds', 'SELECT, INSERT, UPDATE');

-- Investment register used for ROI tracking. Figures are entered by people; nothing here moves money.
CREATE TABLE fin_investments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  invested_on date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  attributable_revenue numeric(14,2) NOT NULL DEFAULT 0,
  attributable_costs numeric(14,2) NOT NULL DEFAULT 0,
  notes text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fin_investments_company ON fin_investments (company_id, invested_on);
CREATE TRIGGER fin_investments_touch BEFORE UPDATE ON fin_investments FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('fin_investments');
