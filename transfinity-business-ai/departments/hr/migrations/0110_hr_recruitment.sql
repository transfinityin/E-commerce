-- =====================================================================
-- HR & Recruitment — vacancies, candidates, applications, assessments,
-- interviews, offers, recommendations, appeals.
-- Hiring decisions (offer / hire / reject) and publishing a vacancy can
-- only be written while the matching Founder approval is executing; the
-- guards below enforce that in the database, not only in application code.
-- =====================================================================

-- Raises unless `p_approval` is an approval of this company that is executing right now
-- with the expected action type. Returns the approval payload (the approved scope).
CREATE FUNCTION hr_executing_approval(p_approval uuid, p_company uuid, p_action text, p_what text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE a approvals;
BEGIN
  IF p_approval IS NULL THEN
    RAISE EXCEPTION 'founder approval required: %', p_what;
  END IF;
  SELECT * INTO a FROM approvals WHERE id = p_approval;
  IF a.id IS NULL OR a.company_id <> p_company THEN
    RAISE EXCEPTION 'founder approval required: approval % not found for this company', p_approval;
  END IF;
  IF a.status <> 'executing' THEN
    RAISE EXCEPTION 'founder approval required: approval % is % (must be executing)', a.id, a.status;
  END IF;
  IF a.action_type <> p_action THEN
    RAISE EXCEPTION 'founder approval required: approval % authorises % and cannot be used for %', a.id, a.action_type, p_what;
  END IF;
  RETURN a.payload;
END $$;

CREATE TABLE hr_settings (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  leave_allowances jsonb NOT NULL DEFAULT '{}',
  onboarding_template jsonb NOT NULL DEFAULT '[]',
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_tenant_rls('hr_settings');

CREATE TABLE hr_vacancies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  title text NOT NULL,
  department text NOT NULL DEFAULT 'General',
  location text NOT NULL DEFAULT '',
  employment_type text NOT NULL DEFAULT 'full_time' CHECK (employment_type IN ('full_time', 'part_time', 'contract', 'internship', 'temporary')),
  openings int NOT NULL DEFAULT 1 CHECK (openings > 0),
  filled int NOT NULL DEFAULT 0 CHECK (filled >= 0),
  salary_min numeric(14,2),
  salary_max numeric(14,2),
  salary_period text NOT NULL DEFAULT 'month' CHECK (salary_period IN ('month', 'year')),
  show_salary boolean NOT NULL DEFAULT true,
  description text NOT NULL DEFAULT '',
  must_have jsonb NOT NULL DEFAULT '[]',
  nice_to_have jsonb NOT NULL DEFAULT '[]',
  min_experience_years numeric(4,1),
  education text,
  weights jsonb NOT NULL DEFAULT '{"skills": 40, "experience": 20, "assessment": 20, "interview": 20}',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open', 'closed')),
  published boolean NOT NULL DEFAULT false,
  published_at timestamptz,
  publish_approval_id uuid REFERENCES approvals(id),
  opened_at timestamptz,
  closed_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (salary_min IS NULL OR salary_max IS NULL OR salary_max >= salary_min),
  CHECK (NOT published OR status = 'open')
);
CREATE INDEX hr_vacancies_company ON hr_vacancies (company_id, status);
CREATE TRIGGER hr_vacancies_touch BEFORE UPDATE ON hr_vacancies FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- A vacancy becomes visible on the public careers page only under an executing hr.publish_vacancy approval for that vacancy.
CREATE FUNCTION hr_vacancy_publish_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE scope jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.published THEN
      RAISE EXCEPTION 'founder approval required: a vacancy cannot be created already published';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.published AND NOT OLD.published THEN
    scope := hr_executing_approval(NEW.publish_approval_id, NEW.company_id, 'hr.publish_vacancy', 'publishing a vacancy');
    IF scope->>'vacancyId' IS DISTINCT FROM NEW.id::text THEN
      RAISE EXCEPTION 'founder approval required: approval % does not cover this vacancy', NEW.publish_approval_id;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hr_vacancies_publish_guard BEFORE INSERT OR UPDATE ON hr_vacancies FOR EACH ROW EXECUTE FUNCTION hr_vacancy_publish_guard();
SELECT app.enable_tenant_rls('hr_vacancies');

CREATE TABLE hr_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  email text,
  phone text,
  source text NOT NULL DEFAULT 'manual',
  anonymised_at timestamptz,
  anonymised_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX hr_candidates_email ON hr_candidates (company_id, lower(email)) WHERE email IS NOT NULL;
CREATE TRIGGER hr_candidates_touch BEFORE UPDATE ON hr_candidates FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('hr_candidates');

CREATE TABLE hr_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  vacancy_id uuid NOT NULL REFERENCES hr_vacancies(id) ON DELETE CASCADE,
  candidate_id uuid NOT NULL REFERENCES hr_candidates(id) ON DELETE CASCADE,
  reference text NOT NULL,
  stage text NOT NULL DEFAULT 'applied'
    CHECK (stage IN ('applied', 'screening', 'assessment', 'interview', 'shortlisted', 'offered', 'hired', 'rejected', 'withdrawn')),
  stage_changed_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL DEFAULT 'manual',
  experience_years numeric(4,1),
  skills jsonb NOT NULL DEFAULT '[]',
  cover_letter text,
  consent boolean NOT NULL DEFAULT false,
  consent_at timestamptz,
  resume_document_id uuid REFERENCES documents(id) ON DELETE SET NULL,
  resume_text text,
  score numeric(6,2),
  score_breakdown jsonb,
  scored_at timestamptz,
  human_reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  human_reviewed_at timestamptz,
  review_note text,
  rejection_reason text,
  decision_approval_id uuid REFERENCES approvals(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (vacancy_id, candidate_id),
  UNIQUE (company_id, reference)
);
CREATE INDEX hr_applications_vacancy ON hr_applications (company_id, vacancy_id, stage);
CREATE TRIGGER hr_applications_touch BEFORE UPDATE ON hr_applications FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- Nobody is offered, hired or rejected without a Founder approval that names this exact application.
CREATE FUNCTION hr_application_stage_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE scope jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.stage IN ('offered', 'hired', 'rejected') THEN
      RAISE EXCEPTION 'founder approval required: an application cannot be created as %', NEW.stage;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.stage IS DISTINCT FROM OLD.stage THEN
    NEW.stage_changed_at := now();
    IF NEW.stage = 'offered' THEN
      scope := hr_executing_approval(NEW.decision_approval_id, NEW.company_id, 'hr.send_offer', 'sending an offer');
      IF scope->>'applicationId' IS DISTINCT FROM NEW.id::text THEN
        RAISE EXCEPTION 'founder approval required: approval % does not cover this candidate', NEW.decision_approval_id;
      END IF;
    ELSIF NEW.stage = 'hired' THEN
      scope := hr_executing_approval(NEW.decision_approval_id, NEW.company_id, 'hr.hire_candidate', 'hiring a candidate');
      IF scope->>'applicationId' IS DISTINCT FROM NEW.id::text THEN
        RAISE EXCEPTION 'founder approval required: approval % does not cover this candidate', NEW.decision_approval_id;
      END IF;
    ELSIF NEW.stage = 'rejected' THEN
      scope := hr_executing_approval(NEW.decision_approval_id, NEW.company_id, 'hr.reject_candidates', 'rejecting a candidate');
      IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(scope->'rejections') r WHERE r->>'applicationId' = NEW.id::text) THEN
        RAISE EXCEPTION 'founder approval required: approval % does not cover this candidate', NEW.decision_approval_id;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hr_applications_stage_guard BEFORE INSERT OR UPDATE ON hr_applications FOR EACH ROW EXECUTE FUNCTION hr_application_stage_guard();
SELECT app.enable_tenant_rls('hr_applications');

-- Per-application timeline: every stage change and decision with who / when / why. Append-only.
CREATE TABLE hr_application_events (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  application_id uuid NOT NULL REFERENCES hr_applications(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  event text NOT NULL,
  from_stage text,
  to_stage text,
  actor_type text NOT NULL,
  actor_id text NOT NULL,
  actor_name text,
  reason text,
  approval_id uuid REFERENCES approvals(id)
);
CREATE INDEX hr_application_events_app ON hr_application_events (application_id, id);
SELECT app.enable_tenant_rls('hr_application_events', 'SELECT, INSERT');
GRANT USAGE, SELECT ON SEQUENCE hr_application_events_id_seq TO tf_tenant;

CREATE TABLE hr_assessments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  vacancy_id uuid NOT NULL REFERENCES hr_vacancies(id) ON DELETE CASCADE,
  title text NOT NULL,
  instructions text NOT NULL DEFAULT '',
  questions jsonb NOT NULL DEFAULT '[]',
  max_score numeric(8,2) NOT NULL DEFAULT 0,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_assessments_vacancy ON hr_assessments (company_id, vacancy_id);
CREATE TRIGGER hr_assessments_touch BEFORE UPDATE ON hr_assessments FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('hr_assessments');

CREATE TABLE hr_assessment_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  assessment_id uuid NOT NULL REFERENCES hr_assessments(id) ON DELETE CASCADE,
  application_id uuid NOT NULL REFERENCES hr_applications(id) ON DELETE CASCADE,
  answers jsonb NOT NULL DEFAULT '[]',
  score numeric(8,2) NOT NULL,
  max_score numeric(8,2) NOT NULL CHECK (max_score > 0),
  percent numeric(6,2) NOT NULL,
  notes text,
  recorded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assessment_id, application_id)
);
CREATE INDEX hr_assessment_results_app ON hr_assessment_results (company_id, application_id);
CREATE TRIGGER hr_assessment_results_touch BEFORE UPDATE ON hr_assessment_results FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('hr_assessment_results');

CREATE TABLE hr_interviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  application_id uuid NOT NULL REFERENCES hr_applications(id) ON DELETE CASCADE,
  interviewer_name text NOT NULL,
  interviewer_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  mode text NOT NULL DEFAULT 'in_person' CHECK (mode IN ('in_person', 'video', 'phone')),
  scheduled_at timestamptz NOT NULL,
  location text,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'completed', 'cancelled', 'no_show')),
  scorecard jsonb NOT NULL DEFAULT '[]',
  overall_rating numeric(4,2),
  recommendation text CHECK (recommendation IN ('strong_yes', 'yes', 'maybe', 'no')),
  notes text,
  invite_approval_id uuid REFERENCES approvals(id),
  invite_sent_at timestamptz,
  completed_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_interviews_app ON hr_interviews (company_id, application_id);
CREATE TRIGGER hr_interviews_touch BEFORE UPDATE ON hr_interviews FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('hr_interviews');

-- A row here IS a job offer: it can only be written while its approval is executing.
CREATE TABLE hr_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  application_id uuid NOT NULL REFERENCES hr_applications(id) ON DELETE CASCADE,
  salary numeric(14,2) NOT NULL,
  salary_period text NOT NULL DEFAULT 'month' CHECK (salary_period IN ('month', 'year')),
  start_date date,
  channel text NOT NULL,
  message text NOT NULL,
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'accepted', 'declined', 'withdrawn')),
  responded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_offers_app ON hr_offers (company_id, application_id);
CREATE TRIGGER hr_offers_requires_approval BEFORE INSERT ON hr_offers
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('hr_offers', 'SELECT, INSERT, UPDATE');

-- The shortlist report handed to the AI CEO / Founder, with the evidence it was built from.
CREATE TABLE hr_recommendations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  vacancy_id uuid NOT NULL REFERENCES hr_vacancies(id) ON DELETE CASCADE,
  report jsonb NOT NULL,
  budget jsonb,
  approval_ids jsonb NOT NULL DEFAULT '[]',
  created_by_type text NOT NULL,
  created_by_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_recommendations_vacancy ON hr_recommendations (company_id, vacancy_id, created_at DESC);
SELECT app.enable_tenant_rls('hr_recommendations');

CREATE TABLE hr_appeals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  application_id uuid NOT NULL REFERENCES hr_applications(id) ON DELETE CASCADE,
  email text,
  message text NOT NULL,
  source text NOT NULL DEFAULT 'careers_page',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'under_review', 'upheld', 'corrected', 'dismissed')),
  outcome_note text,
  re_evaluated boolean NOT NULL DEFAULT false,
  score_before numeric(6,2),
  score_after numeric(6,2),
  reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_appeals_company ON hr_appeals (company_id, status, created_at DESC);
CREATE TRIGGER hr_appeals_touch BEFORE UPDATE ON hr_appeals FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('hr_appeals');
