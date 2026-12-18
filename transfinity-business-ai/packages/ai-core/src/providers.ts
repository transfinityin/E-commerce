import Anthropic from '@anthropic-ai/sdk';
import { RetryableProviderError, type LlmMessage, type LlmProvider, type LlmRequest, type LlmResponse, type LlmToolCall } from './types';

/**
 * Provider-independent model access. The agent runtime only talks to `LlmProvider`.
 *   AI_PROVIDER=rules              built-in deterministic engine (default, no model, no network)
 *   AI_PROVIDER=ollama             local models through Ollama
 *   AI_PROVIDER=anthropic          Claude through the official SDK
 *   AI_PROVIDER=openai-compatible  any /chat/completions server with tool calling
 * API keys are read from server-side environment variables only.
 */
export type ProviderId = 'rules' | 'ollama' | 'anthropic' | 'openai-compatible' | 'mock';

// ---------------------------------- Claude (Anthropic SDK) ----------------------------------

const FALLBACK_CAPABLE = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

export function anthropicProvider(model = process.env.AI_MODEL || 'claude-opus-5-5'): LlmProvider {
  // Credentials resolve from the environment (ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / `ant auth login` profile).
  const client = new Anthropic();
  return {
    id: 'anthropic',
    model,
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const messages = req.messages.map((m) => {
        if (m.role === 'user') return { role: 'user' as const, content: m.content };
        if (m.role === 'assistant') {
          // Replay the model's own content blocks unchanged (thinking + tool_use blocks must round-trip).
          if (m.providerState) return { role: 'assistant' as const, content: m.providerState as any };
          return { role: 'assistant' as const, content: m.content };
        }
        return {
          role: 'user' as const,
          content: m.results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.toolCallId, content: r.content, is_error: r.isError ?? false })),
        };
      });
      const effort = process.env.AI_EFFORT;
      try {
        const response = await client.beta.messages.create({
          model,
          max_tokens: req.maxTokens ?? 16000,
          system: req.system,
          tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as any })),
          messages: messages as any,
          ...(effort ? { output_config: { effort: effort as any } } : {}),
          // On a safety decline the API re-runs the request on a fallback model inside the same call.
          ...(FALLBACK_CAPABLE.has(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as any } : {}),
        } as any);

        const toolCalls: LlmToolCall[] = [];
        let text = '';
        for (const block of response.content as any[]) {
          if (block.type === 'text') text += block.text;
          else if (block.type === 'tool_use') toolCalls.push({ id: block.id, name: block.name, input: (block.input ?? {}) as Record<string, unknown> });
        }
        const stopReason: LlmResponse['stopReason'] =
          response.stop_reason === 'tool_use' ? 'tool_use' : response.stop_reason === 'end_turn' ? 'end' : response.stop_reason === 'max_tokens' ? 'max_tokens' : response.stop_reason === 'refusal' ? 'refusal' : 'other';
        return {
          text,
          toolCalls: stopReason === 'refusal' || stopReason === 'max_tokens' ? [] : toolCalls,
          providerState: response.content,
          stopReason,
          usage: { inputTokens: response.usage?.input_tokens, outputTokens: response.usage?.output_tokens },
        };
      } catch (error) {
        if (error instanceof Anthropic.AuthenticationError) throw new Error('Claude API credentials are missing or invalid (set ANTHROPIC_API_KEY on the server).');
        if (error instanceof Anthropic.RateLimitError) throw new RetryableProviderError('Claude API rate limit reached');
        if (error instanceof Anthropic.APIConnectionError) throw new RetryableProviderError(`Could not reach the Claude API: ${error.message}`);
        if (error instanceof Anthropic.APIError) {
          if ((error.status ?? 0) >= 500) throw new RetryableProviderError(`Claude API error ${error.status}`);
          throw new Error(`Claude API error ${error.status}: ${error.message}`);
        }
        throw error;
      }
    },
  };
}

// ---------------------------------- Ollama (local) ----------------------------------

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(process.env.AI_TIMEOUT_MS ?? 180_000)),
    });
  } catch (err) {
    throw new RetryableProviderError(`Could not reach the model server at ${new URL(url).origin}: ${(err as Error).message}`);
  }
  if (res.status === 429 || res.status >= 500) throw new RetryableProviderError(`Model server answered HTTP ${res.status}`);
  if (!res.ok) throw new Error(`Model server answered HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

export function ollamaProvider(model = process.env.AI_MODEL || 'llama3.1'): LlmProvider {
  const base = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
  return {
    id: 'ollama',
    model,
    async complete(req) {
      const messages: any[] = [{ role: 'system', content: req.system }];
      for (const m of req.messages) {
        if (m.role === 'user') messages.push({ role: 'user', content: m.content });
        else if (m.role === 'assistant') {
          messages.push({ role: 'assistant', content: m.content, ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.input } })) } : {}) });
        } else for (const r of m.results) messages.push({ role: 'tool', tool_name: r.name, content: r.content });
      }
      const data = await postJson(`${base}/api/chat`, {
        model,
        stream: false,
        messages,
        tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
      });
      const calls: LlmToolCall[] = (data?.message?.tool_calls ?? []).map((c: any, i: number) => ({
        id: `call_${Date.now()}_${i}`,
        name: c.function?.name,
        input: typeof c.function?.arguments === 'string' ? safeJson(c.function.arguments) : (c.function?.arguments ?? {}),
      }));
      return {
        text: data?.message?.content ?? '',
        toolCalls: calls,
        stopReason: calls.length ? 'tool_use' : 'end',
        usage: { inputTokens: data?.prompt_eval_count, outputTokens: data?.eval_count },
      };
    },
  };
}

// ---------------------------------- OpenAI-compatible servers ----------------------------------

export function openAiCompatibleProvider(model = process.env.AI_MODEL || 'default'): LlmProvider {
  const base = (process.env.OPENAI_COMPAT_BASE_URL || 'http://127.0.0.1:1234/v1').replace(/\/$/, '');
  return {
    id: 'openai-compatible',
    model,
    async complete(req) {
      const messages: any[] = [{ role: 'system', content: req.system }];
      for (const m of req.messages) {
        if (m.role === 'user') messages.push({ role: 'user', content: m.content });
        else if (m.role === 'assistant') {
          messages.push({
            role: 'assistant',
            content: m.content || null,
            ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}),
          });
        } else for (const r of m.results) messages.push({ role: 'tool', tool_call_id: r.toolCallId, content: r.content });
      }
      const data = await postJson(
        `${base}/chat/completions`,
        { model, messages, tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })) },
        process.env.OPENAI_COMPAT_API_KEY ? { Authorization: `Bearer ${process.env.OPENAI_COMPAT_API_KEY}` } : {},
      );
      const choice = data?.choices?.[0];
      const calls: LlmToolCall[] = (choice?.message?.tool_calls ?? []).map((c: any) => ({ id: c.id, name: c.function?.name, input: safeJson(c.function?.arguments ?? '{}') }));
      return {
        text: choice?.message?.content ?? '',
        toolCalls: calls,
        stopReason: calls.length ? 'tool_use' : choice?.finish_reason === 'length' ? 'max_tokens' : 'end',
        usage: { inputTokens: data?.usage?.prompt_tokens, outputTokens: data?.usage?.completion_tokens },
      };
    },
  };
}

function safeJson(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

// ---------------------------------- scripted provider for tests ----------------------------------

/** Replays scripted responses; used by tests to exercise the LLM loop (tool calls, injection attempts, failures). */
export function mockProvider(script: (LlmResponse | Error | ((req: LlmRequest) => LlmResponse))[]): LlmProvider & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  let i = 0;
  return {
    id: 'mock',
    model: 'mock-1',
    requests,
    async complete(req) {
      requests.push(structuredClone({ ...req, messages: req.messages.map((m) => ({ ...m, providerState: undefined })) as LlmMessage[] }));
      const next = script[Math.min(i, script.length - 1)];
      i++;
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(req) : next;
    },
  };
}

// ---------------------------------- resolution ----------------------------------

let override: LlmProvider | null | undefined;
/** Tests inject a provider here; pass `undefined` to clear. `null` forces the rules engine. */
export function setProviderOverride(p: LlmProvider | null | undefined): void {
  override = p;
}

export function configuredProviderId(): ProviderId {
  const id = (process.env.AI_PROVIDER || 'rules').toLowerCase();
  return (['rules', 'ollama', 'anthropic', 'openai-compatible'] as string[]).includes(id) ? (id as ProviderId) : 'rules';
}

/** Returns the LLM provider to use, or null when the built-in rules engine should answer. */
export function resolveProvider(company?: { aiProvider?: string | null; aiModel?: string | null }): LlmProvider | null {
  if (override !== undefined) return override;
  const serverDefault = configuredProviderId();
  // A company may pick the rules engine, or a different model on the server's configured provider — never a provider the operator has not set up.
  const wanted = company?.aiProvider === 'rules' ? 'rules' : serverDefault;
  const model = company?.aiModel || undefined;
  switch (wanted) {
    case 'ollama':
      return ollamaProvider(model);
    case 'anthropic':
      return anthropicProvider(model);
    case 'openai-compatible':
      return openAiCompatibleProvider(model);
    default:
      return null;
  }
}
