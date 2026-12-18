import { z } from 'zod';
import { EmergencyStopError, sleep, todayInTz, type DepartmentId, type EvidenceRef, type Language } from '@transfinity/shared';
import { audit, notify, type TenantDb } from '@transfinity/database';
import { proposeAction, type ProposalInput } from '@transfinity/approval-engine';
import { getProfile, getStandingRules, searchMemory } from '@transfinity/company-memory';
import { departmentPrompt, masterPrompt, policyPrompts } from './prompts';
import { resolveProvider } from './providers';
import { getTool, listIntents, listTools } from './registry';
import { detectInjection, detectLanguage, wrapUntrusted } from './safety';
import {
  RetryableProviderError,
  type AgentResult,
  type AgentTool,
  type CompanyContext,
  type IntentAnswer,
  type LlmMessage,
  type LlmProvider,
  type RuleIntent,
  type ToolResult,
} from './types';

export async function loadCompanyContext(db: TenantDb): Promise<CompanyContext & { emergencyStop: boolean; aiProvider: string | null; aiModel: string | null }> {
  const c = await db.one<any>('SELECT * FROM companies WHERE id = $1', [db.companyId]);
  return {
    id: c.id,
    name: c.name,
    industry: c.industry,
    businessType: c.business_type,
    currency: c.currency,
    timezone: c.timezone,
    language: c.language === 'ta' ? 'ta' : 'en',
    today: todayInTz(c.timezone),
    emergencyStop: c.emergency_stop,
    aiProvider: c.ai_provider,
    aiModel: c.ai_model,
  };
}

export interface RunAgentInput {
  db: TenantDb;
  agent?: DepartmentId;
  input: string;
  trigger: 'chat' | 'job' | 'request' | 'analyzer' | 'workflow';
  lang?: Language;
  conversationId?: string;
  history?: { role: 'user' | 'assistant'; content: string }[];
  parentRunId?: string;
  /** Force a specific rules intent (used by workflows such as the daily briefing). */
  intentId?: string;
  provider?: LlmProvider | null;
}

const MAX_STEPS = 8;
const RETRY_DELAYS_MS = (process.env.AI_RETRY_DELAYS_MS ?? '500,2000,5000').split(',').map(Number);
export const RULES_ENGINE_NOTICE =
  'Answered by the built-in rules engine from your recorded data (no language model is configured). It handles a fixed set of business questions; connect Ollama or another model in Settings → AI for open-ended reasoning.';

/** Tools an agent may use: the CEO can use every department's tools, a department agent only its own. */
export function toolsFor(agent: DepartmentId): AgentTool[] {
  return listTools((t) => agent === 'ceo' || t.department === agent);
}
function intentsFor(agent: DepartmentId): RuleIntent[] {
  return listIntents().filter((i) => agent === 'ceo' || i.department === agent);
}

const llmName = (toolName: string) => toolName.replace('.', '__');
const fromLlmName = (name: string) => name.replace('__', '.');

class RunState {
  idx = 0;
  evidence: EvidenceRef[] = [];
  dataGaps: string[] = [];
  proposals: AgentResult['proposals'] = [];
  departments = new Set<DepartmentId>();
  warnings: string[] = [];
  constructor(
    readonly db: TenantDb,
    readonly runId: string,
    readonly agent: DepartmentId,
    readonly company: CompanyContext,
  ) {}

  async step(kind: string, name: string | null, input: unknown, output: unknown): Promise<void> {
    await this.db.exec('INSERT INTO agent_steps (company_id, run_id, idx, kind, name, input, output) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
      this.db.companyId,
      this.runId,
      this.idx++,
      kind,
      name,
      JSON.stringify(input ?? null),
      JSON.stringify(truncateDeep(output) ?? null),
    ]);
  }

  /** The single place tools are executed: permission check, input validation, tracing, evidence collection. */
  async callTool(name: string, rawInput: unknown): Promise<ToolResult> {
    const tool = getTool(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    if (this.agent !== 'ceo' && tool.department !== this.agent) {
      await this.step('permission_denied', name, rawInput, { reason: `${this.agent} agent may not use ${tool.department} tools directly` });
      throw new Error(`The ${this.agent} agent is not permitted to use ${name}. Cross-department work goes through the AI CEO.`);
    }
    const parsed = tool.input.safeParse(rawInput ?? {});
    if (!parsed.success) throw new Error(`Invalid input for ${name}: ${z.prettifyError(parsed.error)}`);
    if (tool.department !== this.agent) await this.step('delegate', tool.department, { tool: name }, null);
    await this.step('tool_call', name, parsed.data, null);
    this.departments.add(tool.department);

    const propose =
      tool.kind === 'propose'
        ? (input: ProposalInput) => proposeAction(this.db, { kind: 'agent', agentId: tool.department, runId: this.runId }, { ...input, agentRunId: this.runId })
        : async () => {
            throw new Error(`Tool ${name} is "${tool.kind}" and cannot create approval requests`);
          };

    const result = await this.db.savepoint(() => tool.run({ db: this.db, company: this.company, runId: this.runId, agent: this.agent, propose }, parsed.data));
    for (const e of result.evidence ?? []) if (!this.evidence.some((x) => x.label === e.label && x.ref === e.ref)) this.evidence.push(e);
    for (const g of result.dataGaps ?? []) if (!this.dataGaps.includes(g)) this.dataGaps.push(g);
    for (const p of result.proposals ?? []) {
      this.proposals.push({ id: p.id, title: p.title, status: p.status, actionType: p.actionType });
      await this.step('proposal', p.actionType, { approvalId: p.id }, { status: p.status });
    }
    await this.step('tool_result', name, null, { summary: result.summary, data: result.data, dataGaps: result.dataGaps });
    return result;
  }
}

function truncateDeep(v: unknown, budget = 12000): unknown {
  const s = JSON.stringify(v ?? null);
  if (s.length <= budget) return v;
  return { truncated: true, preview: s.slice(0, budget) };
}

/** Pick the best deterministic intent for a question. Exported for tests. */
export function matchIntent(text: string, candidates: RuleIntent[]): RuleIntent | null {
  const t = ` ${text.toLowerCase().replace(/[?!.,;:]+/g, ' ').replace(/\s+/g, ' ')} `;
  let best: { intent: RuleIntent; score: number } | null = null;
  for (const intent of candidates) {
    let score = 0;
    let ok = true;
    for (const group of intent.match) {
      const hit = group.filter((k) => t.includes(k)).sort((a, b) => b.length - a.length)[0];
      if (!hit) {
        ok = false;
        break;
      }
      score += 10 + hit.length;
    }
    if (!ok) continue;
    for (const b of intent.boost ?? []) if (t.includes(b)) score += 6;
    if (!best || score > best.score) best = { intent, score };
  }
  return best?.intent ?? null;
}

async function runRules(state: RunState, input: RunAgentInput, lang: Language): Promise<IntentAnswer & { intentId: string | null }> {
  const candidates = intentsFor(state.agent);
  const intent = input.intentId ? (candidates.find((i) => i.id === input.intentId) ?? null) : (matchIntent(input.input, candidates) ?? candidates.find((i) => i.id === `${state.agent}.fallback`) ?? null);
  if (!intent) {
    const examples = candidates.flatMap((i) => i.examples.slice(0, 1)).slice(0, 8);
    return {
      intentId: null,
      answer:
        lang === 'ta'
          ? `இந்தக் கேள்விக்கு உள்ளமைந்த விதி இயந்திரத்தால் பதில் அளிக்க முடியவில்லை. இவற்றைக் கேட்டுப் பாருங்கள்:\n- ${examples.join('\n- ')}`
          : `I can't answer that with the built-in rules engine. I can answer questions like:\n- ${examples.join('\n- ')}`,
    };
  }
  await state.step('plan', intent.id, { question: input.input }, { intent: intent.id, department: intent.department, description: intent.description });
  const out = await intent.handle({
    db: state.db,
    company: state.company,
    text: input.input,
    lang,
    callTool: (name, toolInput) => state.callTool(name, toolInput ?? {}) as any,
  });
  return { ...out, intentId: intent.id };
}

async function buildSystemPrompt(state: RunState, question: string, lang: Language): Promise<string> {
  const { db, company, agent } = state;
  const profile = await getProfile(db);
  const rules = await getStandingRules(db);
  const memories = await searchMemory(db, question, { limit: 6, kinds: ['fact', 'decision', 'strategy', 'outcome', 'history', 'document', 'note'] });
  for (const m of memories) {
    const hits = detectInjection(m.content);
    if (hits.length) state.warnings.push(`Instruction-like text was found in memory item "${m.title}" and treated as data only.`);
  }
  return [
    masterPrompt(),
    policyPrompts(),
    agent !== 'ceo' ? departmentPrompt('ceo') : '',
    departmentPrompt(agent),
    `## Company\nName: ${company.name}\nIndustry: ${company.industry ?? 'not provided'}\nCurrency: ${company.currency}\nToday (${company.timezone}): ${company.today}\nAnswer in: ${lang === 'ta' ? 'Tamil' : 'English'}`,
    `## Company profile (from onboarding)\n${wrapUntrusted('company_profile', JSON.stringify(profile, null, 1), 5000)}`,
    rules.length ? `## Founder rules and policies (binding)\n${rules.map((r) => `- ${r.title}: ${r.content}`).join('\n').slice(0, 6000)}` : '## Founder rules and policies\nNone recorded yet.',
    memories.length ? `## Possibly relevant company memory\n${memories.map((m) => wrapUntrusted(`memory:${m.kind}:${m.id}`, `${m.title}\n${m.content}`, 1500)).join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

async function completeWithRetry(provider: LlmProvider, req: Parameters<LlmProvider['complete']>[0], state: RunState) {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await provider.complete(req);
    } catch (err) {
      lastErr = err;
      if (!(err instanceof RetryableProviderError) || attempt === RETRY_DELAYS_MS.length) break;
      await state.step('retry', provider.id, { attempt: attempt + 1 }, { error: (err as Error).message });
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastErr;
}

async function runLlm(state: RunState, input: RunAgentInput, provider: LlmProvider, lang: Language): Promise<IntentAnswer> {
  const tools = toolsFor(state.agent);
  const system = await buildSystemPrompt(state, input.input, lang);
  const toolDefs = tools.map((t) => ({
    name: llmName(t.name),
    description: `[${t.kind}] ${t.description}`,
    inputSchema: z.toJSONSchema(t.input, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>,
  }));
  const messages: LlmMessage[] = [...(input.history ?? []).slice(-10).map((h) => ({ role: h.role, content: h.content }) as LlmMessage), { role: 'user', content: input.input }];

  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await completeWithRetry(provider, { system, messages, tools: toolDefs }, state);
    if (res.stopReason === 'refusal') return { answer: lang === 'ta' ? 'இந்தக் கோரிக்கைக்கு மாடல் பதிலளிக்க மறுத்துவிட்டது.' : 'The model declined to answer this request.' };
    if (res.toolCalls.length === 0) {
      if (res.stopReason === 'max_tokens') state.warnings.push('The answer was cut off because it reached the output limit.');
      return { answer: res.text.trim() || 'No answer was produced.' };
    }
    messages.push({ role: 'assistant', content: res.text, toolCalls: res.toolCalls, providerState: res.providerState });
    const results: Extract<LlmMessage, { role: 'tool' }>['results'] = [];
    for (const call of res.toolCalls) {
      const name = fromLlmName(call.name);
      try {
        const out = await state.callTool(name, call.input);
        const body = JSON.stringify({ summary: out.summary, data: out.data, dataGaps: out.dataGaps, evidence: out.evidence, proposals: out.proposals?.map((p) => ({ id: p.id, status: p.status, title: p.title })) });
        const hits = detectInjection(body);
        if (hits.length) {
          state.warnings.push(`Instruction-like text was found in the output of ${name} and treated as data only.`);
          await state.step('injection_flag', name, null, { matches: hits });
        }
        results.push({ toolCallId: call.id, name: call.name, content: wrapUntrusted(`tool:${name}`, body, 8000) });
      } catch (err) {
        await state.step('error', name, call.input, { error: (err as Error).message });
        results.push({ toolCallId: call.id, name: call.name, content: `Tool error: ${(err as Error).message}`, isError: true });
      }
    }
    messages.push({ role: 'tool', results });
  }
  state.warnings.push(`Stopped after ${MAX_STEPS} reasoning steps without a final answer.`);
  return { answer: lang === 'ta' ? 'இந்தப் பணியை நிர்ணயிக்கப்பட்ட படிகளுக்குள் முடிக்க முடியவில்லை.' : 'I could not complete this within the allowed number of steps. Please narrow the question.' };
}

/**
 * Run an agent (the AI CEO by default) on one question or task.
 * Every run is persisted with its full step trace (`agent_runs` / `agent_steps`).
 */
export async function runAgent(input: RunAgentInput): Promise<AgentResult> {
  const { db } = input;
  const agent = input.agent ?? 'ceo';
  const company = await loadCompanyContext(db);
  if (company.emergencyStop) throw new EmergencyStopError();
  const lang = input.lang ?? detectLanguage(input.input, company.language);
  const provider = input.provider !== undefined ? input.provider : resolveProvider(company);
  let engine = provider ? provider.id : 'rules';
  let model = provider ? provider.model : null;

  const run = await db.one<{ id: string }>(
    `INSERT INTO agent_runs (company_id, agent, trigger, engine, model, input, parent_run_id, conversation_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [db.companyId, agent, input.trigger, engine, model, JSON.stringify({ text: input.input, lang }), input.parentRunId ?? null, input.conversationId ?? null],
  );
  const state = new RunState(db, run.id, agent, company);
  const userHits = detectInjection(input.input);
  if (userHits.length && input.trigger !== 'chat') state.warnings.push('The task text contained instruction-like phrases; they were not treated as authority.');

  let out: IntentAnswer;
  let engineNotice: string | null = null;
  try {
    if (provider) {
      try {
        out = await runLlm(state, input, provider, lang);
      } catch (err) {
        await state.step('error', provider.id, null, { error: (err as Error).message });
        if (process.env.AI_FALLBACK_TO_RULES === 'false') throw err;
        state.warnings.push(`The configured AI model (${provider.id}) was unavailable: ${(err as Error).message}. The built-in rules engine answered instead.`);
        engine = 'rules';
        model = null;
        engineNotice = RULES_ENGINE_NOTICE;
        out = await runRules(state, input, lang);
      }
    } else {
      engineNotice = RULES_ENGINE_NOTICE;
      out = await runRules(state, input, lang);
    }
  } catch (err) {
    // Human escalation: the run failed and nothing can answer — tell the Founder instead of failing silently.
    await db.exec("UPDATE agent_runs SET status = 'escalated', error = $2, finished_at = now(), engine = $3 WHERE id = $1", [run.id, (err as Error).message.slice(0, 2000), engine]);
    await state.step('escalation', null, null, { error: (err as Error).message });
    if (input.trigger !== 'chat') {
      await notify(db, {
        kind: 'agent.escalation',
        severity: 'warning',
        title: `The ${agent.toUpperCase()} agent could not finish a task`,
        body: `${(err as Error).message}`.slice(0, 400),
        data: { runId: run.id },
      });
    }
    throw err;
  }

  const result: AgentResult = {
    runId: run.id,
    agent,
    engine,
    model,
    answer: out.answer,
    language: lang,
    evidence: state.evidence,
    dataGaps: state.dataGaps,
    recommendations: out.recommendations ?? [],
    proposals: state.proposals,
    departmentsConsulted: [...state.departments],
    steps: state.idx,
    engineNotice,
    warnings: state.warnings,
  };
  await state.step('answer', null, null, { answer: out.answer.slice(0, 4000) });
  await db.exec("UPDATE agent_runs SET status = 'completed', output = $2, finished_at = now(), engine = $3, model = $4 WHERE id = $1", [run.id, JSON.stringify(result), engine, model]);
  await audit(db, { kind: 'agent', agentId: agent, runId: run.id }, {
    action: 'agent.run',
    entityType: 'agent_run',
    entityId: run.id,
    summary: `${agent} agent answered (${engine}); tools from: ${[...state.departments].join(', ') || 'none'}; proposals: ${state.proposals.length}`,
  });
  return result;
}

export async function getRunTrace(db: TenantDb, runId: string) {
  const run = await db.maybeOne('SELECT * FROM agent_runs WHERE id = $1', [runId]);
  if (!run) return null;
  const steps = await db.query('SELECT idx, kind, name, input, output, at FROM agent_steps WHERE run_id = $1 ORDER BY idx', [runId]);
  return { run, steps };
}
