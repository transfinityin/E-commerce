import type { z } from 'zod';
import type { Approval, DepartmentId, DepartmentSnapshot, EvidenceRef, Language } from '@transfinity/shared';
import type { TenantDb } from '@transfinity/database';
import type { ProposalInput } from '@transfinity/approval-engine';

export interface CompanyContext {
  id: string;
  name: string;
  industry: string | null;
  businessType: string | null;
  currency: string;
  timezone: string;
  language: Language;
  /** Today's date (YYYY-MM-DD) in the company timezone. */
  today: string;
}

/**
 * Tool permission tiers. There is deliberately NO tier that performs a consequential action:
 *   read    – reads this company's records / authorised public sources
 *   draft   – writes internal, non-consequential drafts or notes
 *   propose – creates a Founder approval request (nothing is executed)
 */
export type ToolKind = 'read' | 'draft' | 'propose';

export interface ToolResult {
  data: unknown;
  /** One-line human summary of the result (used by the rules engine and shown in run traces). */
  summary?: string;
  evidence?: EvidenceRef[];
  /** What could not be answered because data is missing, each with how to obtain it. */
  dataGaps?: string[];
  /** Approvals created by a `propose` tool. */
  proposals?: Approval[];
}

export interface ToolContext {
  db: TenantDb;
  company: CompanyContext;
  runId: string;
  agent: DepartmentId;
  /** Create a Founder approval request on behalf of this agent. Only available to `propose` tools. */
  propose: (input: ProposalInput) => Promise<Approval>;
}

export interface AgentTool<I = any> {
  /** `<department>.<name>` e.g. `finance.get_profit_loss`. */
  name: string;
  department: DepartmentId;
  description: string;
  kind: ToolKind;
  input: z.ZodType<I>;
  run: (ctx: ToolContext, input: I) => Promise<ToolResult>;
}

/** Deterministic question handler used by the built-in rules engine (no LLM required). */
export interface RuleIntent {
  id: string;
  department: DepartmentId;
  description: string;
  /** Example questions (shown as suggestions in the UI). */
  examples: string[];
  /** Lower-case keyword groups: the intent matches when every group has at least one hit. English and Tamil. */
  match: string[][];
  /** Extra score when any of these appear (used to break ties). */
  boost?: string[];
  handle: (ctx: IntentContext) => Promise<IntentAnswer>;
}

export interface IntentContext {
  db: TenantDb;
  company: CompanyContext;
  text: string;
  lang: Language;
  /** Call a registered tool through the runtime (records the step and enforces permissions). */
  callTool: <T = any>(name: string, input?: Record<string, unknown>) => Promise<ToolResult & { data: T }>;
}

export interface IntentAnswer {
  answer: string;
  recommendations?: string[];
}

export interface AgentResult {
  runId: string;
  agent: DepartmentId;
  engine: string;
  model: string | null;
  answer: string;
  language: Language;
  evidence: EvidenceRef[];
  dataGaps: string[];
  recommendations: string[];
  proposals: { id: string; title: string; status: string; actionType: string }[];
  departmentsConsulted: DepartmentId[];
  steps: number;
  /** Shown in the UI so nobody mistakes the rules engine for a language model. */
  engineNotice: string | null;
  warnings: string[];
}

// ------------------------------ LLM provider abstraction ------------------------------

export interface LlmToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export type LlmMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: LlmToolCall[]; providerState?: unknown }
  | { role: 'tool'; results: { toolCallId: string; name: string; content: string; isError?: boolean }[] };

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  tools: LlmToolDef[];
  maxTokens?: number;
}

export interface LlmResponse {
  text: string;
  toolCalls: LlmToolCall[];
  /** Opaque provider payload that must be replayed unchanged on the next turn (e.g. Claude content blocks). */
  providerState?: unknown;
  stopReason: 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface LlmProvider {
  id: string;
  model: string;
  complete: (req: LlmRequest) => Promise<LlmResponse>;
}

/** Marks provider errors that are worth retrying (rate limits, overload, network). */
export class RetryableProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableProviderError';
  }
}

export type SnapshotProvider = (db: TenantDb, company: CompanyContext) => Promise<DepartmentSnapshot>;
