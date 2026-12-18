-- Business Development, Quality & Risk
-- Risk register, quality inspections + CAPA, partnership pipeline.

-- True only while the approval engine is executing this exact Founder-approved action.
CREATE OR REPLACE FUNCTION risk_approval_executing(aid uuid, cid uuid, atype text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM approvals WHERE id = aid AND company_id = cid AND status = 'executing' AND action_type = atype)
$$;

-- ---------------------------------------------------------------------
-- Risk register
-- ---------------------------------------------------------------------
CREATE TABLE risk_risks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text,
  category text NOT NULL DEFAULT 'other',
  likelihood int NOT NULL CHECK (likelihood BETWEEN 1 AND 5),
  impact int NOT NULL CHECK (impact BETWEEN 1 AND 5),
  score int GENERATED ALWAYS AS (likelihood * impact) STORED,
  mitigation_plan text,
  owner text,
  review_date date,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'mitigating', 'accepted', 'closed')),
  source_department text NOT NULL DEFAULT 'risk',
  acceptance_approval_id uuid REFERENCES approvals(id),
  accepted_at timestamptz,
  closed_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_risks_company ON risk_risks (company_id, status);
-- The same risk (title + category) is registered once while it is not closed.
CREATE UNIQUE INDEX risk_risks_live_unique ON risk_risks (company_id, lower(title), lower(category)) WHERE status <> 'closed';
CREATE TRIGGER risk_risks_touch BEFORE UPDATE ON risk_risks FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- Accepting a high risk (likelihood x impact >= 15) is a Founder decision: the row can only
-- reach that state while the matching approval is being executed by the approval engine.
CREATE OR REPLACE FUNCTION risk_risks_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'accepted' AND NEW.likelihood * NEW.impact >= 15
     AND (TG_OP = 'INSERT' OR OLD.status <> 'accepted' OR OLD.likelihood * OLD.impact < 15) THEN
    IF NOT risk_approval_executing(NEW.acceptance_approval_id, NEW.company_id, 'risk.accept_risk') THEN
      RAISE EXCEPTION 'founder approval required: a high risk (score >= 15) can only be accepted through an approved risk.accept_risk action';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER risk_risks_guard_trg BEFORE INSERT OR UPDATE ON risk_risks FOR EACH ROW EXECUTE FUNCTION risk_risks_guard();
SELECT app.enable_tenant_rls('risk_risks', 'SELECT, INSERT, UPDATE');

-- One row per Founder decision to accept a high risk.
CREATE TABLE risk_acceptances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  risk_id uuid NOT NULL REFERENCES risk_risks(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  score int NOT NULL,
  rationale text NOT NULL,
  review_date date,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_acceptances_risk ON risk_acceptances (company_id, risk_id);
CREATE TRIGGER risk_acceptances_requires_approval BEFORE INSERT ON risk_acceptances
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('risk_acceptances', 'SELECT, INSERT');

-- ---------------------------------------------------------------------
-- Quality: inspection records, non-conformances with corrective / preventive action
-- ---------------------------------------------------------------------
CREATE TABLE risk_quality_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  subject text NOT NULL,
  reference text,
  check_date date NOT NULL,
  sample_size int NOT NULL CHECK (sample_size > 0),
  defects int NOT NULL DEFAULT 0 CHECK (defects >= 0),
  result text NOT NULL CHECK (result IN ('pass', 'fail')),
  inspector text,
  notes text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (defects <= sample_size)
);
CREATE INDEX risk_quality_checks_company ON risk_quality_checks (company_id, check_date DESC);
CREATE TRIGGER risk_quality_checks_touch BEFORE UPDATE ON risk_quality_checks FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('risk_quality_checks');

CREATE TABLE risk_ncrs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text,
  check_id uuid REFERENCES risk_quality_checks(id) ON DELETE SET NULL,
  severity text NOT NULL DEFAULT 'minor' CHECK (severity IN ('minor', 'major', 'critical')),
  root_cause text,
  corrective_action text,
  preventive_action text,
  owner text,
  due_date date,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'implemented', 'verified', 'closed')),
  verified_by text,
  verified_on date,
  verification_note text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_ncrs_company ON risk_ncrs (company_id, status);
CREATE TRIGGER risk_ncrs_touch BEFORE UPDATE ON risk_ncrs FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('risk_ncrs');

-- ---------------------------------------------------------------------
-- Business development: opportunity / partnership pipeline
-- ---------------------------------------------------------------------
CREATE TABLE risk_opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  organisation text NOT NULL,
  opp_type text NOT NULL DEFAULT 'partnership' CHECK (opp_type IN ('partnership', 'distribution', 'supplier', 'investor', 'customer', 'other')),
  stage text NOT NULL DEFAULT 'identified' CHECK (stage IN ('identified', 'contacted', 'in_discussion', 'proposal', 'won', 'lost', 'on_hold')),
  estimated_value numeric(14,2),
  contact_name text,
  contact_email text,
  contact_phone text,
  next_step text,
  next_step_date date,
  owner text,
  notes text,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_opportunities_company ON risk_opportunities (company_id, stage);
CREATE TRIGGER risk_opportunities_touch BEFORE UPDATE ON risk_opportunities FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('risk_opportunities');

-- Each row is an outreach message the Founder approved (the message itself is in outbound_messages).
CREATE TABLE risk_outreach (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  opportunity_id uuid NOT NULL REFERENCES risk_opportunities(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  channel text NOT NULL CHECK (channel IN ('email', 'whatsapp')),
  to_address text NOT NULL,
  to_name text,
  subject text,
  body text NOT NULL,
  message_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_outreach_opportunity ON risk_outreach (company_id, opportunity_id);
CREATE TRIGGER risk_outreach_requires_approval BEFORE INSERT ON risk_outreach
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('risk_outreach', 'SELECT, INSERT');
