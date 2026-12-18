-- Digital Marketing: campaigns, content calendar, channel/campaign metrics, UTM links, personas.
-- No live social/ads API is connected: metrics are entered manually or imported from CSV and
-- every row carries its source.

CREATE TABLE mkt_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('instagram', 'facebook', 'google_ads', 'youtube', 'whatsapp', 'email', 'linkedin', 'sms', 'website', 'offline', 'other')),
  objective text NOT NULL DEFAULT '',
  budget numeric(14,2) NOT NULL DEFAULT 0 CHECK (budget >= 0),
  start_date date,
  end_date date,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending', 'active', 'paused', 'completed')),
  -- status the campaign had before it went to the Founder (restored if the request is rejected)
  pending_from text,
  pending_approval_id uuid REFERENCES approvals(id),
  last_approval_id uuid REFERENCES approvals(id),
  launched_at timestamptz,
  review_note text,
  landing_url text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  utm_term text,
  utm_content text,
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
);
CREATE INDEX mkt_campaigns_company ON mkt_campaigns (company_id, status);
CREATE TRIGGER mkt_campaigns_touch BEFORE UPDATE ON mkt_campaigns FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('mkt_campaigns');

-- A campaign can only become active, and a committed budget can only change, while a Founder
-- approval for exactly that action is being executed by the approval engine.
CREATE FUNCTION mkt_campaign_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'founder approval required: a campaign is created as a draft';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.status = 'active' AND OLD.status <> 'active')
     OR (NEW.budget IS DISTINCT FROM OLD.budget AND OLD.status <> 'draft') THEN
    IF NOT EXISTS (
      SELECT 1 FROM approvals a
      WHERE a.id = NEW.last_approval_id AND a.company_id = NEW.company_id AND a.status = 'executing'
        AND a.action_type IN ('marketing.launch_campaign', 'marketing.change_budget')
    ) THEN
      RAISE EXCEPTION 'founder approval required: launching a campaign or changing its committed budget needs an approval that is being executed';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mkt_campaigns_guard BEFORE INSERT OR UPDATE ON mkt_campaigns FOR EACH ROW EXECUTE FUNCTION mkt_campaign_guard();

CREATE TABLE mkt_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  campaign_id uuid REFERENCES mkt_campaigns(id) ON DELETE SET NULL,
  channel text NOT NULL CHECK (channel IN ('instagram', 'facebook', 'google_ads', 'youtube', 'whatsapp', 'email', 'linkedin', 'sms', 'website', 'offline', 'other')),
  title text NOT NULL DEFAULT '',
  content text NOT NULL,
  media_note text NOT NULL DEFAULT '',
  scheduled_date date,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'approved', 'published')),
  approval_id uuid REFERENCES approvals(id),
  approved_at timestamptz,
  review_note text,
  published_url text,
  published_at timestamptz,
  published_recorded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mkt_posts_company ON mkt_posts (company_id, scheduled_date);
CREATE TRIGGER mkt_posts_touch BEFORE UPDATE ON mkt_posts FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('mkt_posts');

-- A post can only be marked approved-for-publishing under an executing Founder approval; the
-- approved text cannot be edited afterwards; "published" can only follow "approved".
CREATE FUNCTION mkt_post_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'founder approval required: a post is created as a draft';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'approved' AND OLD.status NOT IN ('approved', 'published') THEN
    IF NOT EXISTS (
      SELECT 1 FROM approvals a
      WHERE a.id = NEW.approval_id AND a.company_id = NEW.company_id AND a.status = 'executing' AND a.action_type = 'marketing.publish_post'
    ) THEN
      RAISE EXCEPTION 'founder approval required: a post can only be approved for publishing by an approval that is being executed';
    END IF;
  END IF;
  IF NEW.status = 'published' AND OLD.status NOT IN ('approved', 'published') THEN
    RAISE EXCEPTION 'founder approval required: only an approved post can be recorded as published';
  END IF;
  IF OLD.status = 'published' AND NEW.status <> 'published' THEN
    RAISE EXCEPTION 'a published post cannot go back to an earlier status';
  END IF;
  IF OLD.status IN ('approved', 'published') AND NEW.status IN ('approved', 'published')
     AND (NEW.content IS DISTINCT FROM OLD.content OR NEW.channel IS DISTINCT FROM OLD.channel) THEN
    RAISE EXCEPTION 'founder approval required: the approved text and channel of a post cannot be changed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mkt_posts_guard BEFORE INSERT OR UPDATE ON mkt_posts FOR EACH ROW EXECUTE FUNCTION mkt_post_guard();

-- Ledger of consequential marketing actions. Every row exists only under an executing approval.
CREATE TABLE mkt_approved_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  kind text NOT NULL CHECK (kind IN ('launch', 'budget_change', 'publish_post')),
  campaign_id uuid REFERENCES mkt_campaigns(id) ON DELETE CASCADE,
  post_id uuid REFERENCES mkt_posts(id) ON DELETE CASCADE,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mkt_approved_actions_company ON mkt_approved_actions (company_id, created_at DESC);
CREATE TRIGGER mkt_approved_actions_requires_approval BEFORE INSERT ON mkt_approved_actions
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('mkt_approved_actions', 'SELECT, INSERT');

-- Daily metric rows per channel and (optionally) campaign. source says where the numbers came from.
CREATE TABLE mkt_metrics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  metric_date date NOT NULL,
  channel text NOT NULL CHECK (channel IN ('instagram', 'facebook', 'google_ads', 'youtube', 'whatsapp', 'email', 'linkedin', 'sms', 'website', 'offline', 'other')),
  campaign_id uuid REFERENCES mkt_campaigns(id) ON DELETE CASCADE,
  impressions bigint NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  reach bigint NOT NULL DEFAULT 0 CHECK (reach >= 0),
  clicks bigint NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  leads integer NOT NULL DEFAULT 0 CHECK (leads >= 0),
  conversions integer NOT NULL DEFAULT 0 CHECK (conversions >= 0),
  spend numeric(14,2) NOT NULL DEFAULT 0 CHECK (spend >= 0),
  revenue numeric(14,2) NOT NULL DEFAULT 0 CHECK (revenue >= 0),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'csv')),
  import_batch text,
  note text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX mkt_metrics_day ON mkt_metrics (company_id, metric_date, channel, (COALESCE(campaign_id, '00000000-0000-0000-0000-000000000000'::uuid)));
CREATE INDEX mkt_metrics_campaign ON mkt_metrics (campaign_id, metric_date);
CREATE TRIGGER mkt_metrics_touch BEFORE UPDATE ON mkt_metrics FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('mkt_metrics');

CREATE TABLE mkt_utm_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  campaign_id uuid REFERENCES mkt_campaigns(id) ON DELETE SET NULL,
  label text NOT NULL DEFAULT '',
  base_url text NOT NULL,
  utm_source text NOT NULL,
  utm_medium text NOT NULL,
  utm_campaign text NOT NULL,
  utm_term text,
  utm_content text,
  full_url text NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mkt_utm_links_company ON mkt_utm_links (company_id, created_at DESC);
CREATE TRIGGER mkt_utm_links_touch BEFORE UPDATE ON mkt_utm_links FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('mkt_utm_links');

CREATE TABLE mkt_personas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  demographics text NOT NULL DEFAULT '',
  pain_points text NOT NULL DEFAULT '',
  preferred_channels text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mkt_personas_company ON mkt_personas (company_id);
CREATE TRIGGER mkt_personas_touch BEFORE UPDATE ON mkt_personas FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('mkt_personas');
