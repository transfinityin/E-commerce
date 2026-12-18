import type { Approval, DashboardSpec, DepartmentId, DepartmentUi, EvidenceRef, Language, Role } from '@transfinity/shared/client';

export type { Approval, DashboardSpec, DepartmentId, DepartmentUi, EvidenceRef, Language, Role };

export interface SessionUser {
  id: string;
  companyId: string | null;
  email: string;
  name: string;
  role: Role;
  isPlatformAdmin: boolean;
  mfaEnabled: boolean;
}

/** Shape returned by /auth/me, /auth/login and /auth/register (snake_case straight from SQL). */
export interface CompanySummary {
  id: string;
  name: string;
  slug: string;
  industry: string | null;
  business_type: string | null;
  currency: string;
  timezone: string;
  language: Language;
  ui_mode: 'simple' | 'advanced';
  onboarding_status: 'pending' | 'in_progress' | 'completed';
  emergency_stop: boolean;
  emergency_stop_reason: string | null;
  careers_enabled: boolean;
  deletion_requested_at: string | null;
}

export interface MeResponse {
  mfaRequired: boolean;
  user: SessionUser;
  company: CompanySummary | null;
}

export interface FeatureStatus {
  name: string;
  status: 'working' | 'partial' | 'planned';
  note?: string;
}

export interface DepartmentInfo {
  id: DepartmentId;
  name: string;
  short: string;
  tier: 'core' | 'advanced';
  installed: boolean;
  enabled: boolean;
  description: string;
  features: FeatureStatus[];
  hasUi: boolean;
}

export type DepartmentDashboard = DashboardSpec & { features?: FeatureStatus[]; name?: string; description?: string };
export interface DepartmentUiResponse {
  id: DepartmentId;
  name: string;
  description: string;
  features: FeatureStatus[];
  ui: DepartmentUi;
}

export interface OnboardingQuestion {
  id: string;
  section: string;
  type: 'text' | 'longtext' | 'number' | 'money' | 'choice' | 'multi' | 'list';
  options?: { value: string; label: string }[];
  optional?: boolean;
  help?: string;
  text: string;
}
export interface OnboardingState {
  status: 'in_progress' | 'completed';
  progress: { answered: number; total: number };
  question: OnboardingQuestion | null;
  transcript: { role: 'assistant' | 'user'; text: string; questionId?: string; at: string }[];
  answers: Record<string, unknown>;
  acknowledgement?: string;
}

export interface ChatProposal {
  id: string;
  title: string;
  status: string;
  actionType: string;
}
export interface ChatResult {
  conversationId: string;
  messageId: string;
  runId: string | null;
  agent: string;
  engine: string;
  model: string | null;
  answer: string;
  language: Language;
  evidence: EvidenceRef[];
  dataGaps: string[];
  recommendations: string[];
  proposals: ChatProposal[];
  departmentsConsulted: string[];
  steps: number;
  engineNotice: string | null;
  warnings: string[];
}
export interface Conversation {
  id: string;
  title: string;
  channel: string;
  created_at: string;
  updated_at: string;
}
export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  language: string;
  meta: Partial<ChatResult> | null;
  created_at: string;
}
export interface Suggestion {
  id: string;
  department: string;
  description: string;
  example: string;
}
export interface EngineInfo {
  provider: string;
  model: string | null;
  isLanguageModel: boolean;
  notice: string | null;
}
export interface RunTrace {
  run: {
    id: string;
    agent: string;
    trigger: string;
    engine: string;
    model: string | null;
    status: string;
    error: string | null;
    started_at: string;
    finished_at: string | null;
    input?: unknown;
    output?: unknown;
  };
  steps: { idx: number; kind: string; name: string | null; input: unknown; output: unknown; at: string }[];
}

export interface Insight {
  id: string;
  department: string;
  kind: string;
  severity: 'info' | 'opportunity' | 'warning' | 'critical';
  title: string;
  detail: string;
  recommendation: string | null;
  evidence: EvidenceRef[];
  approval_id: string | null;
  status?: string;
  created_at: string;
}

export interface SnapshotMetric {
  key: string;
  label: string;
  value: number | string;
  unit?: string;
  changePct?: number | null;
  verified: boolean;
}
export interface DepartmentSnapshot {
  department: string;
  metrics: SnapshotMetric[];
  highlights: string[];
  dataGaps: string[];
  evidence: EvidenceRef[];
}

export interface Briefing {
  date: string;
  missing?: boolean;
  companyName: string;
  headline: string;
  metrics: (SnapshotMetric & { department: string })[];
  highlights: { department: string; text: string }[];
  insights: { id: string; department: string; severity: string; title: string; detail: string; recommendation: string | null }[];
  pendingApprovals: { id: string; title: string; department: string; riskLevel: string; createdAt: string }[];
  recommendations: string[];
  dataGaps: string[];
  evidence: EvidenceRef[];
  generatedAt: string;
}

export interface Overview {
  company: { name: string; today: string; currency: string };
  snapshots: DepartmentSnapshot[];
  insights: Insight[];
  counts: { pending_approvals: number; unread_notifications: number; agent_runs_24h: number };
  briefing: Briefing | null;
}

export interface ApprovalList {
  items: Approval[];
  counts: Record<string, number>;
}
export interface ApprovalEvent {
  id: number | string;
  at: string;
  event: string;
  actor_type: string;
  actor_id: string;
  data: Record<string, unknown>;
}
export interface OutboundMessage {
  id: string;
  channel: string;
  to_address: string;
  to_name: string | null;
  subject: string | null;
  body: string;
  status: string;
  provider: string | null;
  error: string | null;
  created_at: string;
  sent_at: string | null;
  approval_id?: string;
  approval_title?: string;
}
export interface ApprovalDetail {
  approval: Approval;
  events: ApprovalEvent[];
  messages: OutboundMessage[];
  decider: { id: string; name: string; email: string; role: string } | null;
}
export interface ActionMeta {
  type: string;
  department: string;
  title: string;
  description: string;
  riskLevel: 'low' | 'medium' | 'high';
}
export interface StandingPermission {
  id: string;
  action_type: string;
  description: string;
  constraints: Record<string, string | number | boolean>;
  max_amount: string | number | null;
  max_per_day: number;
  valid_from: string;
  valid_until: string;
  status: 'active' | 'revoked';
  created_at: string;
  revoked_at: string | null;
}

export interface MemoryItem {
  id: string;
  kind: string;
  title: string;
  content: string;
  sourceType: string;
  sourceRef: string | null;
  department: string | null;
  importance: number;
  confidentiality: 'normal' | 'restricted';
  tags: string[];
  createdAt: string;
}
export interface StoredDocument {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  category: string;
  textStatus: string;
  textChars: number;
  createdAt: string;
  note?: string;
}

export interface NotificationItem {
  id: string;
  kind: string;
  severity: 'info' | 'success' | 'warning' | 'critical';
  title: string;
  body: string;
  link: string | null;
  data: Record<string, unknown>;
  read_at: string | null;
  created_at: string;
}

export interface IntegrationItem {
  id: string;
  name: string;
  category: string;
  implementation: 'working' | 'adapter_untested' | 'not_implemented';
  configuredBy: 'server' | 'company';
  fields: { key: string; label: string; secret?: boolean; placeholder?: string }[];
  envVars?: string[];
  notes: string;
  usedBy: string[];
  active: boolean;
  company: { provider: string; status: string; scopes: unknown; connected_at: string | null; last_error: string | null } | null;
}
export interface IntegrationsResponse {
  channels: Record<string, unknown> | unknown;
  aiProvider: string;
  items: IntegrationItem[];
}

export interface TeamUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: 'active' | 'disabled';
  mfa_enabled: boolean;
  last_login_at: string | null;
  created_at: string;
}
export interface SessionRow {
  id: string;
  kind: string;
  device_name: string | null;
  ip: string | null;
  user_agent: string | null;
  created_at: string;
  last_seen_at: string;
  current: boolean;
}
export interface AuditRow {
  id: number | string;
  at: string;
  actor_type: string;
  actor_id: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  summary: string;
  data: unknown;
  hash: string;
}

export interface CareersJob {
  id: string;
  title: string;
  department: string | null;
  location: string | null;
  employmentType: string | null;
  description: string;
  requirements: { mustHave: string[]; niceToHave: string[]; minExperienceYears: number | null; education: string | null } | null;
  salaryRange: string | null;
  postedAt: string;
}
export interface CareersListing {
  company: { name: string };
  jobs: CareersJob[];
}
