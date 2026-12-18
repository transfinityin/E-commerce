import type { DepartmentId, DepartmentSnapshot, EvidenceRef } from '@transfinity/shared';
import type { TenantDb } from '@transfinity/database';
import type { ProposalInput } from '@transfinity/approval-engine';
import type { Approval } from '@transfinity/shared';
import type { AgentTool, CompanyContext, RuleIntent, SnapshotProvider } from './types';

/**
 * Process-wide registries filled by department modules at start-up.
 * The agent runtime, the CEO orchestration layer and the analyzers all work from these,
 * so adding a department never requires touching the engine.
 */
const tools = new Map<string, AgentTool>();
const intents = new Map<string, RuleIntent>();
const snapshots = new Map<DepartmentId, SnapshotProvider>();
const requestHandlers = new Map<string, RequestHandler>();
const analyzers = new Map<string, Analyzer>();

export function registerTool(tool: AgentTool): void {
  if (!/^[a-z]+\.[a-z0-9_]+$/.test(tool.name)) throw new Error(`Tool name must look like "department.name": ${tool.name}`);
  if (!tool.name.startsWith(`${tool.department}.`)) throw new Error(`Tool ${tool.name} must be prefixed with its department`);
  tools.set(tool.name, tool);
}
export function getTool(name: string): AgentTool | undefined {
  return tools.get(name);
}
export function listTools(filter?: (t: AgentTool) => boolean): AgentTool[] {
  const all = [...tools.values()];
  return filter ? all.filter(filter) : all;
}

export function registerIntent(intent: RuleIntent): void {
  intents.set(intent.id, intent);
}
export function listIntents(): RuleIntent[] {
  return [...intents.values()];
}

export function registerSnapshot(department: DepartmentId, provider: SnapshotProvider): void {
  snapshots.set(department, provider);
}
export function getSnapshotProviders(): [DepartmentId, SnapshotProvider][] {
  return [...snapshots.entries()];
}
export async function collectSnapshots(db: TenantDb, company: CompanyContext, only?: DepartmentId[]): Promise<DepartmentSnapshot[]> {
  const out: DepartmentSnapshot[] = [];
  for (const [dept, provider] of snapshots) {
    if (only && !only.includes(dept)) continue;
    try {
      out.push(await db.savepoint(() => provider(db, company)));
    } catch (err) {
      out.push({ department: dept, metrics: [], highlights: [], dataGaps: [`${dept} data could not be read: ${(err as Error).message}`], evidence: [] });
    }
  }
  return out;
}

// ---------------- inter-department requests (always routed through the CEO orchestration layer) ----------------

export interface DepartmentRequestContext {
  db: TenantDb;
  company: CompanyContext;
  from: DepartmentId;
  payload: Record<string, any>;
}
export type RequestHandler = (ctx: DepartmentRequestContext) => Promise<{ response: Record<string, unknown>; evidence?: EvidenceRef[] }>;

/** `type` is namespaced by the receiving department, e.g. registerRequestHandler('finance', 'budget_check', ...). */
export function registerRequestHandler(department: DepartmentId, type: string, handler: RequestHandler): void {
  requestHandlers.set(`${department}:${type}`, handler);
}
export function getRequestHandler(department: DepartmentId, type: string): RequestHandler | undefined {
  return requestHandlers.get(`${department}:${type}`);
}
export function listRequestTypes(): string[] {
  return [...requestHandlers.keys()];
}

// ---------------- proactive analyzers ----------------

export interface InsightInput {
  kind: string;
  severity: 'info' | 'opportunity' | 'warning' | 'critical';
  title: string;
  detail: string;
  recommendation?: string;
  evidence: EvidenceRef[];
  /** Stable key so the same finding is not reported twice (include the period, e.g. `low-stock:<sku>:2026-12`). */
  dedupeKey: string;
  /** Optional proposal to put in front of the Founder together with the insight. Never executed without approval. */
  proposal?: ProposalInput;
}

export interface AnalyzerContext {
  db: TenantDb;
  company: CompanyContext;
  /** Ask another department something via the CEO orchestration layer. */
  ask: (to: DepartmentId, type: string, payload: Record<string, unknown>, subject?: string) => Promise<Record<string, any> | null>;
}

export interface Analyzer {
  id: string;
  department: DepartmentId;
  description: string;
  run: (ctx: AnalyzerContext) => Promise<InsightInput[]>;
}

export function registerAnalyzer(analyzer: Analyzer): void {
  analyzers.set(analyzer.id, analyzer);
}
export function listAnalyzers(): Analyzer[] {
  return [...analyzers.values()];
}

export type { Approval };

/** Test helper: wipe every registry. */
export function resetRegistries(): void {
  tools.clear();
  intents.clear();
  snapshots.clear();
  requestHandlers.clear();
  analyzers.clear();
}
