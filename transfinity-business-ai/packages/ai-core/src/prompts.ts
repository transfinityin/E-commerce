import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { DepartmentId } from '@transfinity/shared';
import { REPO_ROOT } from '@transfinity/database';

/** Prompts are plain Markdown files under /prompts so they can be reviewed and versioned like code. */
const cache = new Map<string, string>();
const PROMPT_DIR = path.join(REPO_ROOT, 'prompts');

function read(rel: string): string {
  if (cache.has(rel)) return cache.get(rel)!;
  const file = path.join(PROMPT_DIR, rel);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  cache.set(rel, text);
  return text;
}

export function masterPrompt(): string {
  // MASTER_PROMPT.md is the Founder's preserved product brief; the runtime constitution is SYSTEM_PROMPT.md.
  return read('SYSTEM_PROMPT.md');
}
export function departmentPrompt(id: DepartmentId): string {
  return read(path.join('departments', `${id}.md`));
}
export function policyPrompts(): string {
  const dir = path.join(PROMPT_DIR, 'policies');
  if (!existsSync(dir)) return '';
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => read(path.join('policies', f)))
    .join('\n\n');
}
export function clearPromptCache(): void {
  cache.clear();
}
