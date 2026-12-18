import { createHash } from 'node:crypto';
import { canonicalJson } from './util';

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}
/** Hash of an approval scope. Stored at proposal time and re-checked at execution time. */
export function hashPayload(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}
