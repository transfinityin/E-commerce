-- =====================================================================
-- TRANSFINITY BUSINESS AI — core schema
-- Tenant isolation: every tenant table carries company_id and a row-level
-- security policy bound to the NOLOGIN role `tf_tenant`. Application code
-- runs tenant work as `SET LOCAL ROLE tf_tenant` with app.company_id set,
-- so a query can never see or write another company's rows.
-- =====================================================================
CREATE SCHEMA IF NOT EXISTS app;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'tf_tenant') THEN
    CREATE ROLE tf_tenant NOLOGIN;
  END IF;
END $$;

DO $$
BEGIN
  EXECUTE format('GRANT tf_tenant TO %I', current_user);
EXCEPTION WHEN OTHERS THEN
  NULL; -- superusers / already-members do not need the grant
END $$;

GRANT USAGE ON SCHEMA public TO tf_tenant;
GRANT USAGE ON SCHEMA app TO tf_tenant;

CREATE OR REPLACE FUNCTION app.current_company_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.company_id', true), '')::uuid
$$;

-- Applies the standard tenant policy + grants to a table that has company_id.
CREATE OR REPLACE FUNCTION app.enable_tenant_rls(tbl regclass, privileges text DEFAULT 'SELECT, INSERT, UPDATE, DELETE')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %s FOR ALL TO tf_tenant
       USING (company_id = app.current_company_id())
       WITH CHECK (company_id = app.current_company_id())', tbl);
  EXECUTE format('GRANT %s ON %s TO tf_tenant', privileges, tbl);
END $$;

CREATE OR REPLACE FUNCTION app.touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------
-- Companies & users
-- ---------------------------------------------------------------------
CREATE TABLE companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  industry text,
  business_type text,
  region text,
  country text NOT NULL DEFAULT 'IN',
  currency text NOT NULL DEFAULT 'INR',
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  language text NOT NULL DEFAULT 'en',
  ui_mode text NOT NULL DEFAULT 'simple' CHECK (ui_mode IN ('simple', 'advanced')),
  onboarding_status text NOT NULL DEFAULT 'pending' CHECK (onboarding_status IN ('pending', 'in_progress', 'completed')),
  emergency_stop boolean NOT NULL DEFAULT false,
  emergency_stop_at timestamptz,
  emergency_stop_by uuid,
  emergency_stop_reason text,
  ai_provider text,
  ai_model text,
  plan text NOT NULL DEFAULT 'trial',
  careers_enabled boolean NOT NULL DEFAULT true,
  deletion_requested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER companies_touch BEFORE UPDATE ON companies FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON companies FOR ALL TO tf_tenant
  USING (id = app.current_company_id()) WITH CHECK (id = app.current_company_id());
GRANT SELECT, UPDATE ON companies TO tf_tenant;

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid REFERENCES companies(id) ON DELETE CASCADE,
  email text NOT NULL,
  name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'employee' CHECK (role IN ('founder', 'admin', 'manager', 'employee', 'viewer')),
  is_platform_admin boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  mfa_enabled boolean NOT NULL DEFAULT false,
  mfa_secret_enc text,
  mfa_recovery_hashes text[] NOT NULL DEFAULT '{}',
  failed_logins int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  preferences jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_unique ON users (lower(email));
CREATE INDEX users_company ON users (company_id);
CREATE TRIGGER users_touch BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('users');

-- Sessions are system-level (looked up before a tenant is known); tf_tenant gets no access.
CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id uuid REFERENCES companies(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  kind text NOT NULL DEFAULT 'web' CHECK (kind IN ('web', 'device')),
  device_name text,
  mfa_pending boolean NOT NULL DEFAULT false,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user ON sessions (user_id);
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------
-- Audit log: append-only, hash-chained per company (tamper evident)
-- ---------------------------------------------------------------------
CREATE TABLE audit_logs (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
  actor_id text NOT NULL,
  action text NOT NULL,
  entity_type text,
  entity_id text,
  summary text NOT NULL DEFAULT '',
  data jsonb NOT NULL DEFAULT '{}',
  ip text,
  prev_hash text,
  hash text
);
CREATE INDEX audit_company_at ON audit_logs (company_id, id DESC);
CREATE INDEX audit_entity ON audit_logs (company_id, entity_type, entity_id);

CREATE OR REPLACE FUNCTION app.audit_row_hash(prev text, r audit_logs) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(
    coalesce(prev, '') || '|' || r.company_id::text || '|' || r.actor_type || '|' || r.actor_id || '|' ||
    r.action || '|' || coalesce(r.entity_type, '') || '|' || coalesce(r.entity_id, '') || '|' ||
    r.summary || '|' || r.data::text, 'UTF8')), 'hex')
$$;

CREATE OR REPLACE FUNCTION app.audit_chain() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
DECLARE prev text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.company_id::text, 42));
  SELECT hash INTO prev FROM audit_logs WHERE company_id = NEW.company_id ORDER BY id DESC LIMIT 1;
  NEW.prev_hash := prev;
  NEW.hash := app.audit_row_hash(prev, NEW);
  RETURN NEW;
END $$;
CREATE TRIGGER audit_chain_trg BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION app.audit_chain();

CREATE OR REPLACE FUNCTION app.audit_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.allow_company_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_logs is append-only';
END $$;
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION app.audit_immutable();

-- Returns the id of the first broken link, or NULL when the chain is intact.
CREATE OR REPLACE FUNCTION app.verify_audit_chain(p_company uuid) RETURNS bigint
LANGUAGE plpgsql STABLE AS $$
DECLARE r audit_logs; prev text := NULL;
BEGIN
  FOR r IN SELECT * FROM audit_logs WHERE company_id = p_company ORDER BY id LOOP
    IF r.prev_hash IS DISTINCT FROM prev OR r.hash IS DISTINCT FROM app.audit_row_hash(prev, r) THEN
      RETURN r.id;
    END IF;
    prev := r.hash;
  END LOOP;
  RETURN NULL;
END $$;
SELECT app.enable_tenant_rls('audit_logs', 'SELECT, INSERT');
GRANT USAGE, SELECT ON SEQUENCE audit_logs_id_seq TO tf_tenant;

-- ---------------------------------------------------------------------
-- Company profile, onboarding, memory, documents
-- ---------------------------------------------------------------------
CREATE TABLE company_profiles (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  data jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_tenant_rls('company_profiles');

CREATE TABLE onboarding_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed')),
  answers jsonb NOT NULL DEFAULT '{}',
  transcript jsonb NOT NULL DEFAULT '[]',
  current_question text,
  started_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
SELECT app.enable_tenant_rls('onboarding_sessions');

CREATE TABLE memory_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('profile', 'fact', 'decision', 'rule', 'policy', 'strategy', 'outcome', 'document', 'note', 'history')),
  title text NOT NULL,
  content text NOT NULL,
  source_type text NOT NULL DEFAULT 'founder' CHECK (source_type IN ('founder', 'onboarding', 'approval', 'document', 'agent', 'system', 'research')),
  source_ref text,
  department text,
  importance int NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  confidentiality text NOT NULL DEFAULT 'normal' CHECK (confidentiality IN ('normal', 'restricted')),
  tags text[] NOT NULL DEFAULT '{}',
  is_active boolean NOT NULL DEFAULT true,
  superseded_by uuid REFERENCES memory_items(id),
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('simple', coalesce(content, '')), 'B')
  ) STORED
);
CREATE INDEX memory_search ON memory_items USING gin (search);
CREATE INDEX memory_company_kind ON memory_items (company_id, kind, created_at DESC);
SELECT app.enable_tenant_rls('memory_items');

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  filename text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL,
  sha256 text NOT NULL,
  storage_key text NOT NULL,
  encrypted boolean NOT NULL DEFAULT true,
  category text NOT NULL DEFAULT 'other',
  text_status text NOT NULL DEFAULT 'pending' CHECK (text_status IN ('pending', 'extracted', 'unsupported', 'failed')),
  text_chars int NOT NULL DEFAULT 0,
  owner_type text,
  owner_id text,
  uploaded_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_tenant_rls('documents');

-- ---------------------------------------------------------------------
-- Founder approval engine
-- ---------------------------------------------------------------------
CREATE TABLE standing_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  action_type text NOT NULL,
  description text NOT NULL,
  constraints jsonb NOT NULL DEFAULT '{}',
  max_amount numeric(14,2),
  max_per_day int NOT NULL DEFAULT 1 CHECK (max_per_day > 0),
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CHECK (valid_until > valid_from)
);
SELECT app.enable_tenant_rls('standing_permissions');

CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  action_type text NOT NULL,
  department text NOT NULL,
  title text NOT NULL,
  summary text NOT NULL,
  payload jsonb NOT NULL,
  payload_hash text NOT NULL,
  evidence jsonb NOT NULL DEFAULT '[]',
  cost_estimate numeric(14,2),
  currency text,
  benefits jsonb NOT NULL DEFAULT '[]',
  risks jsonb NOT NULL DEFAULT '[]',
  risk_level text NOT NULL DEFAULT 'medium' CHECK (risk_level IN ('low', 'medium', 'high')),
  requested_by_type text NOT NULL CHECK (requested_by_type IN ('user', 'agent', 'system')),
  requested_by_id text NOT NULL,
  agent_run_id uuid,
  origin text NOT NULL DEFAULT 'ai_proposal' CHECK (origin IN ('ai_proposal', 'user_request', 'founder_direct', 'standing_permission')),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled', 'executing', 'executed', 'failed')),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  decision_note text,
  standing_permission_id uuid REFERENCES standing_permissions(id),
  expires_at timestamptz,
  execution_result jsonb,
  executed_at timestamptz,
  verification jsonb,
  verified boolean,
  revision_of uuid REFERENCES approvals(id),
  related_type text,
  related_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Any state past "pending" needs a recorded Founder decision. Silence is never approval.
  CONSTRAINT approvals_decision_recorded CHECK (
    status IN ('pending', 'expired', 'cancelled') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)
  )
);
CREATE INDEX approvals_company_status ON approvals (company_id, status, created_at DESC);
CREATE INDEX approvals_related ON approvals (company_id, related_type, related_id);

-- Database-level guard: the approval scope is immutable, only a Founder of the
-- same company can decide, state can only move along the legal path, and
-- nothing may start executing while Emergency Stop is active.
CREATE OR REPLACE FUNCTION app.approvals_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE decider users; stopped boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'approval must be created as pending (or approved by a founder directly)';
    END IF;
    IF NEW.status = 'approved' AND NEW.origin NOT IN ('founder_direct', 'standing_permission') THEN
      RAISE EXCEPTION 'only founder_direct or standing_permission approvals may be created approved';
    END IF;
    IF NEW.origin = 'standing_permission' AND NEW.standing_permission_id IS NULL THEN
      RAISE EXCEPTION 'standing_permission approvals must reference the permission';
    END IF;
  ELSE
    IF NEW.payload IS DISTINCT FROM OLD.payload OR NEW.payload_hash IS DISTINCT FROM OLD.payload_hash
       OR NEW.action_type IS DISTINCT FROM OLD.action_type OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'approval scope is immutable (action_type, payload and company cannot change)';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NOT (
        (OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected', 'expired', 'cancelled')) OR
        (OLD.status = 'approved' AND NEW.status IN ('executing', 'cancelled')) OR
        (OLD.status = 'executing' AND NEW.status IN ('executed', 'failed')) OR
        (OLD.status = 'failed' AND NEW.status IN ('executing', 'cancelled'))
      ) THEN
        RAISE EXCEPTION 'illegal approval transition % -> %', OLD.status, NEW.status;
      END IF;
    ELSIF OLD.status <> 'pending' AND (NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decided_at IS DISTINCT FROM OLD.decided_at) THEN
      RAISE EXCEPTION 'approval decision cannot be rewritten';
    END IF;
  END IF;

  IF NEW.status IN ('approved', 'rejected') AND (TG_OP = 'INSERT' OR OLD.status = 'pending') THEN
    SELECT * INTO decider FROM users WHERE id = NEW.decided_by;
    IF decider.id IS NULL OR decider.company_id IS DISTINCT FROM NEW.company_id
       OR decider.role <> 'founder' OR decider.status <> 'active' THEN
      RAISE EXCEPTION 'only an active Founder of this company can decide an approval';
    END IF;
    IF NEW.decided_at IS NULL THEN NEW.decided_at := now(); END IF;
  END IF;

  IF NEW.status = 'executing' THEN
    SELECT emergency_stop INTO stopped FROM companies WHERE id = NEW.company_id;
    IF stopped THEN
      RAISE EXCEPTION 'emergency stop is active for this company';
    END IF;
    IF NEW.expires_at IS NOT NULL AND NEW.expires_at < now() AND OLD.status = 'approved' THEN
      RAISE EXCEPTION 'approval has expired';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approvals_guard_trg BEFORE INSERT OR UPDATE ON approvals FOR EACH ROW EXECUTE FUNCTION app.approvals_guard();
SELECT app.enable_tenant_rls('approvals', 'SELECT, INSERT, UPDATE');

CREATE TABLE approval_events (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  event text NOT NULL,
  actor_type text NOT NULL,
  actor_id text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX approval_events_approval ON approval_events (approval_id, id);
SELECT app.enable_tenant_rls('approval_events', 'SELECT, INSERT');
GRANT USAGE, SELECT ON SEQUENCE approval_events_id_seq TO tf_tenant;

-- Attach to any table whose rows ARE a consequential action (outbound message,
-- payment, job offer ...). The row can only be written while its approval is executing.
CREATE OR REPLACE FUNCTION app.require_approved_action() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE a approvals;
BEGIN
  IF NEW.approval_id IS NULL THEN
    RAISE EXCEPTION 'founder approval required: % rows must reference an approval', TG_TABLE_NAME;
  END IF;
  SELECT * INTO a FROM approvals WHERE id = NEW.approval_id;
  IF a.id IS NULL OR a.company_id <> NEW.company_id THEN
    RAISE EXCEPTION 'founder approval required: approval % not found for this company', NEW.approval_id;
  END IF;
  IF a.status <> 'executing' THEN
    RAISE EXCEPTION 'founder approval required: approval % is % (must be executing)', a.id, a.status;
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------
-- Outbound communications (email / WhatsApp). Insert only under an approval.
-- ---------------------------------------------------------------------
CREATE TABLE outbound_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  channel text NOT NULL CHECK (channel IN ('email', 'whatsapp', 'sms')),
  to_address text NOT NULL,
  to_name text,
  subject text,
  body text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'simulated', 'failed')),
  provider text,
  provider_ref text,
  error text,
  related_type text,
  related_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX outbound_company ON outbound_messages (company_id, created_at DESC);
CREATE TRIGGER outbound_requires_approval BEFORE INSERT ON outbound_messages
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('outbound_messages', 'SELECT, INSERT, UPDATE');

-- ---------------------------------------------------------------------
-- Notifications, jobs, realtime
-- ---------------------------------------------------------------------
CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  audience text NOT NULL DEFAULT 'founders' CHECK (audience IN ('founders', 'managers', 'user', 'all')),
  kind text NOT NULL,
  severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'success', 'warning', 'critical')),
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  link text,
  data jsonb NOT NULL DEFAULT '{}',
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_company ON notifications (company_id, created_at DESC);
SELECT app.enable_tenant_rls('notifications');

-- Persistent job queue (claimed with FOR UPDATE SKIP LOCKED by the workers).
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid REFERENCES companies(id) ON DELETE CASCADE,
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'dead', 'cancelled')),
  run_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 4,
  last_error text,
  result jsonb,
  locked_by text,
  locked_at timestamptz,
  dedupe_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX jobs_ready ON jobs (run_at) WHERE status = 'queued';
CREATE UNIQUE INDEX jobs_dedupe ON jobs (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');
SELECT app.enable_tenant_rls('jobs', 'SELECT, INSERT');

-- ---------------------------------------------------------------------
-- Agent engine: runs, steps, conversations, inter-department bus, insights
-- ---------------------------------------------------------------------
CREATE TABLE conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  channel text NOT NULL DEFAULT 'web' CHECK (channel IN ('web', 'voice', 'desktop')),
  title text NOT NULL DEFAULT 'Conversation',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_tenant_rls('conversations');

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  language text NOT NULL DEFAULT 'en',
  meta jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX messages_conversation ON messages (conversation_id, created_at);
SELECT app.enable_tenant_rls('messages');

CREATE TABLE agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  agent text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('chat', 'job', 'request', 'analyzer', 'workflow')),
  engine text NOT NULL,
  model text,
  input jsonb NOT NULL DEFAULT '{}',
  output jsonb,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'escalated')),
  error text,
  parent_run_id uuid REFERENCES agent_runs(id),
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX agent_runs_company ON agent_runs (company_id, started_at DESC);
SELECT app.enable_tenant_rls('agent_runs', 'SELECT, INSERT, UPDATE');

CREATE TABLE agent_steps (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  idx int NOT NULL,
  kind text NOT NULL,
  name text,
  input jsonb,
  output jsonb,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX agent_steps_run ON agent_steps (run_id, idx);
SELECT app.enable_tenant_rls('agent_steps', 'SELECT, INSERT');
GRANT USAGE, SELECT ON SEQUENCE agent_steps_id_seq TO tf_tenant;

-- Departments never call each other directly: requests go through the CEO orchestration layer.
CREATE TABLE department_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  from_department text NOT NULL,
  to_department text NOT NULL,
  type text NOT NULL,
  subject text NOT NULL DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed', 'unsupported')),
  response jsonb,
  error text,
  correlation_id uuid,
  agent_run_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX dept_requests_company ON department_requests (company_id, created_at DESC);
SELECT app.enable_tenant_rls('department_requests');

CREATE TABLE insights (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  department text NOT NULL,
  kind text NOT NULL,
  severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'opportunity', 'warning', 'critical')),
  title text NOT NULL,
  detail text NOT NULL,
  recommendation text,
  evidence jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'acknowledged', 'dismissed', 'actioned')),
  dedupe_key text,
  approval_id uuid REFERENCES approvals(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX insights_dedupe ON insights (company_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX insights_company ON insights (company_id, created_at DESC);
SELECT app.enable_tenant_rls('insights');

CREATE TABLE briefings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  briefing_date date NOT NULL,
  summary text NOT NULL,
  data jsonb NOT NULL,
  engine text NOT NULL DEFAULT 'rules',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, briefing_date)
);
SELECT app.enable_tenant_rls('briefings');

-- ---------------------------------------------------------------------
-- Integrations, department toggles, data export / deletion requests
-- ---------------------------------------------------------------------
CREATE TABLE integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  provider text NOT NULL,
  status text NOT NULL DEFAULT 'not_connected' CHECK (status IN ('not_connected', 'connected', 'error')),
  config_enc text,
  scopes text[] NOT NULL DEFAULT '{}',
  connected_by uuid REFERENCES users(id),
  connected_at timestamptz,
  last_checked_at timestamptz,
  last_error text,
  UNIQUE (company_id, provider)
);
SELECT app.enable_tenant_rls('integrations');

CREATE TABLE company_departments (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  department_id text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  settings jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (company_id, department_id)
);
SELECT app.enable_tenant_rls('company_departments');

CREATE TABLE data_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('export', 'deletion')),
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'completed', 'cancelled', 'failed')),
  requested_by uuid REFERENCES users(id),
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
SELECT app.enable_tenant_rls('data_requests');
