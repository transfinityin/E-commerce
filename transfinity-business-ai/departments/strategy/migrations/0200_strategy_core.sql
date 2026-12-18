-- Business Strategy & Innovation
-- Goals / OKRs with progress history, initiatives, SWOT, decision log, notes, scenario simulations.

CREATE TABLE strat_goals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text,
  metric text,
  unit text,
  baseline numeric(16,2),
  target numeric(16,2),
  current numeric(16,2),
  start_date date,
  due_date date,
  owner text,
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'active', 'achieved', 'missed', 'dropped')),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'profile_draft', 'agent')),
  -- The Founder approval under which the goal was adopted or last changed.
  decision_approval_id uuid REFERENCES approvals(id),
  adopted_at timestamptz,
  closed_at timestamptz,
  last_progress_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX strat_goals_company ON strat_goals (company_id, status);
CREATE TRIGGER strat_goals_touch BEFORE UPDATE ON strat_goals FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- Adopting or changing a company goal is a Founder decision. A goal is created as a proposal
-- (freely editable); from then on its status and definition can only change while the matching
-- approval is being executed by the approval engine. Progress updates (current value) stay free.
CREATE OR REPLACE FUNCTION strat_goals_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'proposed' AND current_setting('app.allow_company_purge', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION 'founder approval required: an adopted goal cannot be deleted (drop it through strategy.change_goal)';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'proposed' THEN
      RAISE EXCEPTION 'founder approval required: a goal is created as a proposal and adopted through strategy.adopt_goal';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'proposed' AND NEW.status = 'proposed' THEN
    RETURN NEW;
  END IF;
  IF (NEW.status, NEW.title, NEW.description, NEW.metric, NEW.unit, NEW.baseline, NEW.target, NEW.due_date, NEW.owner)
     IS DISTINCT FROM (OLD.status, OLD.title, OLD.description, OLD.metric, OLD.unit, OLD.baseline, OLD.target, OLD.due_date, OLD.owner) THEN
    IF NOT EXISTS (
      SELECT 1 FROM approvals a
      WHERE a.id = NEW.decision_approval_id AND a.company_id = NEW.company_id AND a.status = 'executing'
        AND a.action_type IN ('strategy.adopt_goal', 'strategy.change_goal')
    ) THEN
      RAISE EXCEPTION 'founder approval required: a company goal can only be adopted or changed through an approved strategy action';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER strat_goals_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON strat_goals FOR EACH ROW EXECUTE FUNCTION strat_goals_guard();
SELECT app.enable_tenant_rls('strat_goals');

-- Progress history (the current value over time).
CREATE TABLE strat_goal_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  goal_id uuid NOT NULL REFERENCES strat_goals(id) ON DELETE CASCADE,
  value numeric(16,2) NOT NULL,
  note text,
  recorded_on date NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX strat_goal_updates_goal ON strat_goal_updates (company_id, goal_id, recorded_on);
SELECT app.enable_tenant_rls('strat_goal_updates', 'SELECT, INSERT');

-- One row per Founder decision on a goal (adoption or change), written only under the approval.
CREATE TABLE strat_goal_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  goal_id uuid NOT NULL REFERENCES strat_goals(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  kind text NOT NULL CHECK (kind IN ('adopt', 'change')),
  changes jsonb NOT NULL DEFAULT '{}',
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX strat_goal_decisions_goal ON strat_goal_decisions (company_id, goal_id);
CREATE TRIGGER strat_goal_decisions_requires_approval BEFORE INSERT ON strat_goal_decisions
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('strat_goal_decisions', 'SELECT, INSERT');

CREATE TABLE strat_initiatives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  goal_id uuid REFERENCES strat_goals(id) ON DELETE SET NULL,
  title text NOT NULL,
  description text,
  owner text,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'in_progress', 'done', 'on_hold', 'cancelled')),
  start_date date,
  end_date date,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX strat_initiatives_company ON strat_initiatives (company_id, status);
CREATE TRIGGER strat_initiatives_touch BEFORE UPDATE ON strat_initiatives FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('strat_initiatives');

CREATE TABLE strat_swot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  quadrant text NOT NULL CHECK (quadrant IN ('strength', 'weakness', 'opportunity', 'threat')),
  content text NOT NULL,
  basis text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX strat_swot_company ON strat_swot (company_id, quadrant);
CREATE TRIGGER strat_swot_touch BEFORE UPDATE ON strat_swot FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('strat_swot');

-- Decision log: append-only record of strategic decisions people have made.
CREATE TABLE strat_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  decision text NOT NULL,
  rationale text,
  decided_on date NOT NULL,
  decided_by text,
  approval_id uuid REFERENCES approvals(id),
  goal_id uuid REFERENCES strat_goals(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX strat_decisions_company ON strat_decisions (company_id, decided_on DESC);
SELECT app.enable_tenant_rls('strat_decisions', 'SELECT, INSERT');

CREATE TABLE strat_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  title text NOT NULL,
  content text NOT NULL,
  tags text[] NOT NULL DEFAULT '{}',
  author text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX strat_notes_company ON strat_notes (company_id, created_at DESC);
CREATE TRIGGER strat_notes_touch BEFORE UPDATE ON strat_notes FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('strat_notes');

-- Scenario simulations are estimates by construction: `verified` can never be true.
CREATE TABLE strat_simulations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  assumptions jsonb NOT NULL,
  baseline jsonb NOT NULL,
  projection jsonb NOT NULL,
  summary jsonb NOT NULL,
  notes jsonb NOT NULL DEFAULT '[]',
  verified boolean NOT NULL DEFAULT false CHECK (verified = false),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX strat_simulations_company ON strat_simulations (company_id, created_at DESC);
SELECT app.enable_tenant_rls('strat_simulations', 'SELECT, INSERT, DELETE');
