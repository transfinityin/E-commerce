-- Market Research & Competitor Intelligence.
-- Evidence comes from PUBLIC web pages that were really fetched (URL + fetch timestamp + hash)
-- or is labelled as an estimate / unverified Founder statement. No search engine is connected.

CREATE TABLE res_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  title text NOT NULL,
  question text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX res_projects_company ON res_projects (company_id, created_at DESC);
CREATE TRIGGER res_projects_touch BEFORE UPDATE ON res_projects FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('res_projects');

CREATE TABLE res_competitors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  website text,
  notes text NOT NULL DEFAULT '',
  last_refreshed_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX res_competitors_name ON res_competitors (company_id, lower(name));
CREATE TRIGGER res_competitors_touch BEFORE UPDATE ON res_competitors FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('res_competitors');

-- One row per fetch attempt of a public page: an immutable piece of evidence.
CREATE TABLE res_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid REFERENCES res_projects(id) ON DELETE SET NULL,
  competitor_id uuid REFERENCES res_competitors(id) ON DELETE SET NULL,
  url text NOT NULL,
  final_url text,
  status text NOT NULL CHECK (status IN ('fetched', 'blocked', 'failed')),
  http_status integer,
  blocked_reason text,
  title text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  excerpt text NOT NULL DEFAULT '',
  headings jsonb NOT NULL DEFAULT '[]',
  prices jsonb NOT NULL DEFAULT '[]',
  links jsonb NOT NULL DEFAULT '[]',
  content_hash text,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  injection_flagged boolean NOT NULL DEFAULT false,
  injection_matches jsonb NOT NULL DEFAULT '[]',
  purpose text NOT NULL DEFAULT '',
  requested_by text NOT NULL DEFAULT 'user',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX res_sources_company ON res_sources (company_id, fetched_at DESC);
CREATE INDEX res_sources_project ON res_sources (project_id);
SELECT app.enable_tenant_rls('res_sources');

CREATE TABLE res_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid REFERENCES res_projects(id) ON DELETE SET NULL,
  competitor_id uuid REFERENCES res_competitors(id) ON DELETE SET NULL,
  statement text NOT NULL,
  finding_type text NOT NULL CHECK (finding_type IN ('fact', 'estimate', 'founder_statement')),
  confidence text NOT NULL DEFAULT 'medium' CHECK (confidence IN ('high', 'medium', 'low')),
  category text NOT NULL DEFAULT 'other' CHECK (category IN ('competitor_strength', 'competitor_weakness', 'customer_complaint', 'demand', 'marketing', 'pricing', 'opportunity', 'risk', 'other')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by_agent boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX res_findings_company ON res_findings (company_id, created_at DESC);
CREATE TRIGGER res_findings_touch BEFORE UPDATE ON res_findings FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('res_findings');

CREATE TABLE res_finding_sources (
  finding_id uuid NOT NULL REFERENCES res_findings(id) ON DELETE CASCADE,
  source_id uuid NOT NULL REFERENCES res_sources(id) ON DELETE RESTRICT,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  PRIMARY KEY (finding_id, source_id)
);
CREATE INDEX res_finding_sources_source ON res_finding_sources (source_id);
SELECT app.enable_tenant_rls('res_finding_sources', 'SELECT, INSERT, DELETE');

-- Evidence rule enforced by the database: at COMMIT, every 'fact' must cite at least one source.
CREATE FUNCTION res_fact_needs_source() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE fid uuid;
BEGIN
  IF TG_TABLE_NAME = 'res_findings' THEN fid := NEW.id; ELSE fid := OLD.finding_id; END IF;
  IF EXISTS (
    SELECT 1 FROM res_findings f
    WHERE f.id = fid AND f.finding_type = 'fact'
      AND NOT EXISTS (SELECT 1 FROM res_finding_sources s WHERE s.finding_id = f.id)
  ) THEN
    RAISE EXCEPTION 'evidence required: a fact finding must cite at least one fetched source';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER res_findings_fact_source AFTER INSERT OR UPDATE ON res_findings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION res_fact_needs_source();
CREATE CONSTRAINT TRIGGER res_finding_sources_fact_source AFTER DELETE ON res_finding_sources
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION res_fact_needs_source();

CREATE TABLE res_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid REFERENCES res_projects(id) ON DELETE SET NULL,
  title text NOT NULL,
  content text NOT NULL,
  citations jsonb NOT NULL DEFAULT '[]',
  finding_count integer NOT NULL DEFAULT 0,
  source_count integer NOT NULL DEFAULT 0,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX res_reports_company ON res_reports (company_id, created_at DESC);
SELECT app.enable_tenant_rls('res_reports', 'SELECT, INSERT, DELETE');

CREATE TABLE res_watch_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  competitor_id uuid NOT NULL REFERENCES res_competitors(id) ON DELETE CASCADE,
  url text NOT NULL,
  label text NOT NULL DEFAULT '',
  last_checked_at timestamptz,
  last_changed_at timestamptz,
  last_status text,
  last_error text,
  last_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (competitor_id, url)
);
CREATE INDEX res_watch_pages_company ON res_watch_pages (company_id);
CREATE TRIGGER res_watch_pages_touch BEFORE UPDATE ON res_watch_pages FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('res_watch_pages');

CREATE TABLE res_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  competitor_id uuid NOT NULL REFERENCES res_competitors(id) ON DELETE CASCADE,
  watch_page_id uuid NOT NULL REFERENCES res_watch_pages(id) ON DELETE CASCADE,
  url text NOT NULL,
  final_url text,
  status text NOT NULL CHECK (status IN ('fetched', 'blocked', 'failed')),
  http_status integer,
  blocked_reason text,
  content_hash text,
  title text NOT NULL DEFAULT '',
  headings jsonb NOT NULL DEFAULT '[]',
  prices jsonb NOT NULL DEFAULT '[]',
  links jsonb NOT NULL DEFAULT '[]',
  excerpt text NOT NULL DEFAULT '',
  injection_flagged boolean NOT NULL DEFAULT false,
  changed boolean NOT NULL DEFAULT false,
  fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX res_snapshots_page ON res_snapshots (watch_page_id, fetched_at DESC);
SELECT app.enable_tenant_rls('res_snapshots', 'SELECT, INSERT, DELETE');

-- Differences between two consecutive successful snapshots of the same watched page.
CREATE TABLE res_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  competitor_id uuid NOT NULL REFERENCES res_competitors(id) ON DELETE CASCADE,
  watch_page_id uuid NOT NULL REFERENCES res_watch_pages(id) ON DELETE CASCADE,
  snapshot_id uuid NOT NULL REFERENCES res_snapshots(id) ON DELETE CASCADE,
  previous_snapshot_id uuid NOT NULL REFERENCES res_snapshots(id) ON DELETE CASCADE,
  url text NOT NULL,
  change_type text NOT NULL CHECK (change_type IN ('new_heading', 'removed_heading', 'price_change', 'new_link', 'title_change', 'content_change')),
  detail text NOT NULL,
  old_value text,
  new_value text,
  injection_flagged boolean NOT NULL DEFAULT false,
  previous_fetched_at timestamptz NOT NULL,
  detected_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX res_changes_company ON res_changes (company_id, detected_at DESC);
SELECT app.enable_tenant_rls('res_changes', 'SELECT, INSERT, DELETE');
