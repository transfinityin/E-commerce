import type { DepartmentId } from './departments';
import type { Role } from './roles';

/** Who is doing something. Every audit record and approval carries one of these. */
export type Actor =
  | { kind: 'user'; userId: string; role: Role; name?: string }
  | { kind: 'agent'; agentId: DepartmentId; runId?: string }
  | { kind: 'system'; name: string };

export function actorId(a: Actor): string {
  return a.kind === 'user' ? a.userId : a.kind === 'agent' ? a.agentId : a.name;
}

export type Confidence = 'high' | 'medium' | 'low';

/**
 * A pointer to where a statement came from. The AI CEO may only state facts that
 * carry evidence; `verified:false` marks estimates/predictions and must be shown as such.
 */
export interface EvidenceRef {
  kind: 'record' | 'metric' | 'document' | 'web' | 'memory' | 'calculation' | 'user_statement';
  label: string;
  /** internal reference such as `finance.transactions:2026-12-01..2026-12-17` or a row id */
  ref?: string;
  url?: string;
  fetchedAt?: string;
  verified: boolean;
  confidence?: Confidence;
  excerpt?: string;
}

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'cancelled', 'executing', 'executed', 'failed'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export type ApprovalOrigin = 'ai_proposal' | 'user_request' | 'founder_direct' | 'standing_permission';

export interface Approval {
  id: string;
  companyId: string;
  actionType: string;
  department: DepartmentId;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  payloadHash: string;
  evidence: EvidenceRef[];
  costEstimate: number | null;
  currency: string | null;
  benefits: string[];
  risks: string[];
  riskLevel: 'low' | 'medium' | 'high';
  requestedByType: Actor['kind'];
  requestedById: string;
  agentRunId: string | null;
  origin: ApprovalOrigin;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  standingPermissionId: string | null;
  expiresAt: string | null;
  executionResult: unknown;
  executedAt: string | null;
  verification: unknown;
  verified: boolean | null;
  revisionOf: string | null;
  relatedType: string | null;
  relatedId: string | null;
  createdAt: string;
}

/** Generic dashboard description returned by every department; the web app renders it without per-department code. */
export interface DashboardSpec {
  department: DepartmentId;
  generatedAt: string;
  kpis: { key: string; label: string; value: string | number; unit?: string; changePct?: number | null; hint?: string; verified?: boolean }[];
  charts: {
    key: string;
    title: string;
    type: 'line' | 'bar' | 'pie';
    xKey: string;
    series: { key: string; label: string }[];
    data: Record<string, string | number>[];
    note?: string;
  }[];
  tables: { key: string; title: string; columns: { key: string; label: string }[]; rows: Record<string, unknown>[]; emptyText?: string }[];
  notices: { level: 'info' | 'warning' | 'limitation'; text: string }[];
}

/** What a department contributes to the daily briefing / business snapshot. */
export interface DepartmentSnapshot {
  department: DepartmentId;
  metrics: { key: string; label: string; value: number | string; unit?: string; changePct?: number | null; verified: boolean }[];
  highlights: string[];
  /** Things the department could not answer because data is missing, with how to obtain it. */
  dataGaps: string[];
  evidence: EvidenceRef[];
}

export type Language = 'en' | 'ta';

// ---------------------------------------------------------------------------------------------
// Declarative department UI. A department describes its screens as data; the web app renders
// lists, forms and row actions from this description, so every department gets a working UI
// without per-department frontend code. Bespoke pages can still be added in apps/web.
// ---------------------------------------------------------------------------------------------
export type UiFieldType = 'text' | 'textarea' | 'number' | 'money' | 'date' | 'datetime' | 'select' | 'multiselect' | 'email' | 'phone' | 'url' | 'boolean' | 'tags' | 'file';

export interface UiField {
  key: string;
  label: string;
  type: UiFieldType;
  required?: boolean;
  options?: { value: string; label: string }[];
  /** Load select options from a list endpoint of the same API (path relative to /api/v1). */
  optionsFrom?: { path: string; valueKey: string; labelKey: string };
  placeholder?: string;
  help?: string;
  defaultValue?: string | number | boolean;
}

export type UiColumnFormat = 'text' | 'money' | 'number' | 'percent' | 'date' | 'datetime' | 'badge' | 'boolean' | 'tags' | 'link';

export interface UiColumn {
  key: string;
  label: string;
  format?: UiColumnFormat;
}

export interface UiAction {
  key: string;
  label: string;
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** Path relative to /api/v1; `:id` (or any `:column`) is replaced from the row. */
  path: string;
  fields?: UiField[];
  /** Ask "are you sure?" with this text before calling. */
  confirm?: string;
  /** True when the call creates a Founder approval request (unless the Founder is the caller). The UI says so. */
  approval?: boolean;
  roles?: Role[];
  /** Only show the action when row[field] is one of these values. */
  showWhen?: { field: string; in: (string | number | boolean)[] };
  style?: 'primary' | 'default' | 'danger';
}

export interface UiResource {
  key: string;
  title: string;
  description?: string;
  /** GET endpoint returning an array of rows (or `{ items: [...] }`). */
  list: { path: string; columns: UiColumn[]; filters?: UiField[]; emptyText?: string };
  /** Form to add a record. When `upload` is true the form is sent as multipart/form-data with the `file` field. */
  create?: { path: string; label: string; fields: UiField[]; approval?: boolean; upload?: boolean; roles?: Role[] };
  rowActions?: UiAction[];
  /** GET endpoint (with :id) returning an object shown in a detail drawer. */
  detail?: { path: string };
  roles?: Role[];
}

export interface DepartmentUi {
  resources: UiResource[];
  /** Page-level actions that are not tied to a row (e.g. "Run analysis", "Import CSV"). */
  actions?: UiAction[];
}
