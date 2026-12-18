-- =====================================================================
-- HR & Recruitment — employees, onboarding, attendance, leave, tasks,
-- escalations, performance reviews.
-- Tasks are created and changed only under a Founder approval; salary,
-- role and employment status change only under hr.change_employment.
-- =====================================================================

CREATE TABLE hr_employees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code text NOT NULL,
  name text NOT NULL,
  email text,
  phone text,
  department text NOT NULL DEFAULT 'General',
  designation text NOT NULL DEFAULT '',
  manager_id uuid REFERENCES hr_employees(id) ON DELETE SET NULL,
  join_date date,
  employment_type text NOT NULL DEFAULT 'full_time' CHECK (employment_type IN ('full_time', 'part_time', 'contract', 'internship', 'temporary')),
  salary numeric(14,2),
  salary_period text NOT NULL DEFAULT 'month' CHECK (salary_period IN ('month', 'year')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'on_notice', 'terminated')),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  application_id uuid REFERENCES hr_applications(id) ON DELETE SET NULL,
  hire_approval_id uuid REFERENCES approvals(id),
  change_approval_id uuid REFERENCES approvals(id),
  terminated_at date,
  termination_reason text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);
CREATE UNIQUE INDEX hr_employees_user ON hr_employees (company_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX hr_employees_application ON hr_employees (application_id) WHERE application_id IS NOT NULL;
CREATE INDEX hr_employees_company ON hr_employees (company_id, status, department);
CREATE TRIGGER hr_employees_touch BEFORE UPDATE ON hr_employees FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

CREATE FUNCTION hr_employee_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE scope jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Turning a candidate into an employee is the hiring decision itself.
    IF NEW.application_id IS NOT NULL THEN
      scope := hr_executing_approval(NEW.hire_approval_id, NEW.company_id, 'hr.hire_candidate', 'hiring a candidate');
      IF scope->>'applicationId' IS DISTINCT FROM NEW.application_id::text THEN
        RAISE EXCEPTION 'founder approval required: approval % does not cover this candidate', NEW.hire_approval_id;
      END IF;
    END IF;
    IF NEW.status <> 'active' THEN
      RAISE EXCEPTION 'an employee record must be created as active';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.salary IS DISTINCT FROM OLD.salary OR NEW.salary_period IS DISTINCT FROM OLD.salary_period
     OR NEW.designation IS DISTINCT FROM OLD.designation OR NEW.department IS DISTINCT FROM OLD.department
     OR NEW.status IS DISTINCT FROM OLD.status THEN
    scope := hr_executing_approval(NEW.change_approval_id, NEW.company_id, 'hr.change_employment', 'changing salary, role or employment status');
    IF scope->>'employeeId' IS DISTINCT FROM NEW.id::text THEN
      RAISE EXCEPTION 'founder approval required: approval % does not cover this employee', NEW.change_approval_id;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hr_employees_guard BEFORE INSERT OR UPDATE ON hr_employees FOR EACH ROW EXECUTE FUNCTION hr_employee_guard();
SELECT app.enable_tenant_rls('hr_employees', 'SELECT, INSERT, UPDATE');

-- A row here IS an employment change (termination, role change, salary change).
CREATE TABLE hr_employment_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  employee_id uuid NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('termination', 'role_change', 'salary_change')),
  before jsonb NOT NULL DEFAULT '{}',
  after jsonb NOT NULL DEFAULT '{}',
  effective_date date,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_employment_changes_emp ON hr_employment_changes (company_id, employee_id, created_at DESC);
CREATE TRIGGER hr_employment_changes_requires_approval BEFORE INSERT ON hr_employment_changes
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();
SELECT app.enable_tenant_rls('hr_employment_changes', 'SELECT, INSERT');

CREATE TABLE hr_onboarding_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
  title text NOT NULL,
  sort int NOT NULL DEFAULT 0,
  done boolean NOT NULL DEFAULT false,
  done_at timestamptz,
  done_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_onboarding_items_emp ON hr_onboarding_items (company_id, employee_id, sort);
SELECT app.enable_tenant_rls('hr_onboarding_items');

CREATE TABLE hr_attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
  work_date date NOT NULL,
  status text NOT NULL DEFAULT 'present' CHECK (status IN ('present', 'absent', 'half_day', 'leave', 'holiday')),
  check_in timestamptz,
  check_out timestamptz,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('self', 'manual', 'import')),
  note text,
  recorded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, work_date),
  CHECK (check_out IS NULL OR check_in IS NULL OR check_out >= check_in)
);
CREATE INDEX hr_attendance_date ON hr_attendance (company_id, work_date);
CREATE TRIGGER hr_attendance_touch BEFORE UPDATE ON hr_attendance FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('hr_attendance');

-- Leave is decided by a person (manager / admin / Founder); decided_by is mandatory once decided.
CREATE TABLE hr_leave_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
  leave_type text NOT NULL DEFAULT 'casual',
  start_date date NOT NULL,
  end_date date NOT NULL,
  days numeric(5,1) NOT NULL CHECK (days > 0),
  reason text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_by_name text,
  decided_at timestamptz,
  decision_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date),
  CHECK (status IN ('pending', 'cancelled') OR (decided_by_name IS NOT NULL AND decided_at IS NOT NULL))
);
CREATE INDEX hr_leave_company ON hr_leave_requests (company_id, status, start_date);
CREATE TRIGGER hr_leave_touch BEFORE UPDATE ON hr_leave_requests FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('hr_leave_requests');

-- A row here IS a task assignment. It is created under hr.assign_task and its assignee,
-- deadline, wording or cancellation change only under hr.change_task for that task.
CREATE TABLE hr_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES approvals(id),
  change_approval_id uuid REFERENCES approvals(id),
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  assignee_employee_id uuid REFERENCES hr_employees(id) ON DELETE SET NULL,
  department text NOT NULL,
  due_date date,
  priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'blocked', 'done', 'cancelled')),
  progress int NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  source_type text,
  source_id text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_tasks_company ON hr_tasks (company_id, status, due_date);
CREATE INDEX hr_tasks_assignee ON hr_tasks (company_id, assignee_employee_id, status);
CREATE TRIGGER hr_tasks_touch BEFORE UPDATE ON hr_tasks FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER hr_tasks_requires_approval BEFORE INSERT ON hr_tasks
  FOR EACH ROW EXECUTE FUNCTION app.require_approved_action();

CREATE FUNCTION hr_task_change_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE scope jsonb;
BEGIN
  -- Whole-company deletion cascades through here (assignee set to NULL); nothing is being decided then.
  IF current_setting('app.allow_company_purge', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF NEW.approval_id IS DISTINCT FROM OLD.approval_id THEN
    RAISE EXCEPTION 'the approval a task was assigned under cannot be changed';
  END IF;
  IF NEW.assignee_employee_id IS DISTINCT FROM OLD.assignee_employee_id OR NEW.due_date IS DISTINCT FROM OLD.due_date
     OR NEW.title IS DISTINCT FROM OLD.title OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.priority IS DISTINCT FROM OLD.priority OR NEW.department IS DISTINCT FROM OLD.department
     OR (NEW.status = 'cancelled' AND OLD.status <> 'cancelled') THEN
    scope := hr_executing_approval(NEW.change_approval_id, NEW.company_id, 'hr.change_task', 'changing a task');
    IF scope->>'taskId' IS DISTINCT FROM NEW.id::text THEN
      RAISE EXCEPTION 'founder approval required: approval % does not cover this task', NEW.change_approval_id;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hr_tasks_change_guard BEFORE UPDATE ON hr_tasks FOR EACH ROW EXECUTE FUNCTION hr_task_change_guard();
SELECT app.enable_tenant_rls('hr_tasks', 'SELECT, INSERT, UPDATE');

-- Everything that happens to a task (progress, status, approved changes, escalations). Append-only.
CREATE TABLE hr_task_updates (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  task_id uuid NOT NULL REFERENCES hr_tasks(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  kind text NOT NULL CHECK (kind IN ('assigned', 'progress', 'status', 'comment', 'change', 'escalation')),
  actor_type text NOT NULL,
  actor_id text NOT NULL,
  actor_name text,
  progress int,
  status text,
  note text,
  approval_id uuid REFERENCES approvals(id)
);
CREATE INDEX hr_task_updates_task ON hr_task_updates (task_id, id);
SELECT app.enable_tenant_rls('hr_task_updates', 'SELECT, INSERT');
GRANT USAGE, SELECT ON SEQUENCE hr_task_updates_id_seq TO tf_tenant;

CREATE TABLE hr_escalations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  task_id uuid NOT NULL REFERENCES hr_tasks(id) ON DELETE CASCADE,
  employee_id uuid REFERENCES hr_employees(id) ON DELETE SET NULL,
  reason text NOT NULL,
  proposed_due_date date,
  impact text NOT NULL DEFAULT '',
  options jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolution text,
  resolution_approval_id uuid REFERENCES approvals(id),
  resolved_by text,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_escalations_company ON hr_escalations (company_id, status, created_at DESC);
CREATE UNIQUE INDEX hr_escalations_one_open ON hr_escalations (task_id) WHERE status = 'open';
CREATE TRIGGER hr_escalations_touch BEFORE UPDATE ON hr_escalations FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_tenant_rls('hr_escalations');

CREATE TABLE hr_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
  period_start date NOT NULL,
  period_end date NOT NULL,
  ratings jsonb NOT NULL DEFAULT '{}',
  overall_rating numeric(4,2) NOT NULL CHECK (overall_rating BETWEEN 1 AND 5),
  strengths text,
  improvements text,
  notes text,
  reviewer_id uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewer_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start)
);
CREATE INDEX hr_reviews_emp ON hr_reviews (company_id, employee_id, period_end DESC);
SELECT app.enable_tenant_rls('hr_reviews');
