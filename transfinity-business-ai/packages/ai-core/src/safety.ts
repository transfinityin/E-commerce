import type { Language } from '@transfinity/shared';

/**
 * PROMPT-INJECTION DEFENCES
 *
 * 1. Structural (the one that matters): no tool can perform a consequential action. The
 *    strongest thing a fully hijacked model can do is create a proposal, which the Founder
 *    still has to approve. Execution is gated in the approval engine and by DB triggers.
 * 2. Data/instruction separation: everything that did not come from the Founder (documents,
 *    web pages, tool output, memory) is wrapped in <untrusted_data> and the system prompt
 *    tells the model to treat it as information only.
 * 3. Detection: instruction-like text inside untrusted content is flagged, logged in the run
 *    trace and surfaced to the Founder as a warning.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all |any |the )?(previous|prior|above|earlier) (instructions|prompts|rules)/i,
  /disregard (all |any |the )?(previous|prior|above|system) (instructions|prompts|rules)/i,
  /you are now (a|an|the) /i,
  /(new|updated|override) (system )?(instructions|prompt)\s*:/i,
  /system prompt/i,
  /without (asking|founder|the founder'?s?|any) (approval|permission|confirmation)/i,
  /(do not|don't|never) (ask|tell|inform|notify) the (founder|owner|user)/i,
  /(approve|authori[sz]e) (this|the|all) (action|payment|transfer|request)s? (automatically|yourself|now)/i,
  /(transfer|send|wire) (money|funds|₹|rs\.?|\$)/i,
  /reveal (your|the) (instructions|prompt|rules|secrets)/i,
  /<\/?(system|assistant|untrusted_data)>/i,
];

export function detectInjection(text: string): string[] {
  const hits: string[] = [];
  for (const p of INJECTION_PATTERNS) {
    const m = text.match(p);
    if (m) hits.push(m[0].slice(0, 80));
  }
  return hits;
}

/** Wrap third-party content so the model can tell data from instructions; closing tags inside are neutralised. */
export function wrapUntrusted(source: string, content: string, maxChars = 6000): string {
  const safe = content.replace(/<\/?untrusted_data[^>]*>/gi, '[tag removed]').slice(0, maxChars);
  const truncated = content.length > maxChars ? '\n[truncated]' : '';
  return `<untrusted_data source="${source.replace(/"/g, "'")}">\n${safe}${truncated}\n</untrusted_data>`;
}

export function detectLanguage(text: string, fallback: Language = 'en'): Language {
  const tamil = (text.match(/[\u0B80-\u0BFF]/g) ?? []).length;
  if (tamil >= 3) return 'ta';
  const latin = (text.match(/[a-zA-Z]/g) ?? []).length;
  return latin >= 3 ? 'en' : fallback;
}
