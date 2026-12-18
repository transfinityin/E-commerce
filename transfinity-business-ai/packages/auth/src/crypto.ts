import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM encryption for data at rest (uploaded documents, MFA secrets,
 * integration credentials). The key comes from DATA_ENCRYPTION_KEY (32 bytes, base64 or hex).
 */
function masterKey(): Buffer {
  const raw = process.env.DATA_ENCRYPTION_KEY;
  if (!raw) throw new Error('DATA_ENCRYPTION_KEY is not set (run `npm run setup` to generate one)');
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('DATA_ENCRYPTION_KEY must decode to exactly 32 bytes');
  return key;
}

/** Per-company subkey so one company's ciphertext can never be decrypted in another company's context. */
function companyKey(companyId: string): Buffer {
  return createHash('sha256').update(masterKey()).update('|company|').update(companyId).digest();
}

export function encryptBuffer(companyId: string, plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', companyKey(companyId), iv);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.from('TF1'), iv, cipher.getAuthTag(), enc]);
}

export function decryptBuffer(companyId: string, blob: Buffer): Buffer {
  if (blob.subarray(0, 3).toString() !== 'TF1') throw new Error('Unknown ciphertext format');
  const iv = blob.subarray(3, 15);
  const tag = blob.subarray(15, 31);
  const decipher = createDecipheriv('aes-256-gcm', companyKey(companyId), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(blob.subarray(31)), decipher.final()]);
}

export function encryptString(companyId: string, plain: string): string {
  return encryptBuffer(companyId, Buffer.from(plain, 'utf8')).toString('base64');
}
export function decryptString(companyId: string, enc: string): string {
  return decryptBuffer(companyId, Buffer.from(enc, 'base64')).toString('utf8');
}
