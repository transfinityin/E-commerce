import { describe, expect, it, beforeAll } from 'vitest';
import { assertPasswordStrength, base32Decode, base32Encode, decryptBuffer, decryptString, encryptBuffer, encryptString, generateTotpSecret, hashPassword, totpCode, totpUri, verifyPassword, verifyTotp } from './index';

beforeAll(() => {
  process.env.DATA_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
});

describe('passwords', () => {
  it('hashes with a random salt and verifies in constant time', async () => {
    const a = await hashPassword('Correct-Horse-42');
    const b = await hashPassword('Correct-Horse-42');
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('Correct-Horse-42', a)).toBe(true);
    expect(await verifyPassword('correct-horse-42', a)).toBe(false);
    expect(await verifyPassword('x', 'not-a-hash')).toBe(false);
  });
  it('enforces a minimum strength', () => {
    expect(() => assertPasswordStrength('short1')).toThrow(/at least 10/);
    expect(() => assertPasswordStrength('onlyletterslong')).toThrow(/letters and numbers/);
    expect(() => assertPasswordStrength('long-enough-123')).not.toThrow();
  });
});

describe('TOTP (RFC 6238)', () => {
  it('matches the RFC 6238 SHA-1 test vectors', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    expect(totpCode(secret, 59_000)).toBe('287082');
    expect(totpCode(secret, 1111111109_000)).toBe('081804');
    expect(totpCode(secret, 1234567890_000)).toBe('005924');
    expect(totpCode(secret, 20000000000_000)).toBe('353130');
  });
  it('accepts the current and adjacent windows only', () => {
    const secret = generateTotpSecret();
    const now = 1_800_000_000_000;
    expect(verifyTotp(secret, totpCode(secret, now), now)).toBe(true);
    expect(verifyTotp(secret, totpCode(secret, now - 30_000), now)).toBe(true);
    expect(verifyTotp(secret, totpCode(secret, now - 120_000), now)).toBe(false);
    expect(verifyTotp(secret, '12345', now)).toBe(false);
    expect(verifyTotp(secret, 'abcdef', now)).toBe(false);
  });
  it('round-trips base32 and builds an otpauth URI', () => {
    const buf = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 16]);
    expect(base32Decode(base32Encode(buf)).equals(buf)).toBe(true);
    expect(totpUri('ABC', 'founder@example.com')).toMatch(/^otpauth:\/\/totp\/.*secret=ABC.*issuer=/);
  });
});

describe('encryption at rest (AES-256-GCM, per-company key)', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  it('round-trips and uses a fresh nonce every time', () => {
    const one = encryptString(A, 'GSTIN 33ABCDE1234F1Z5');
    const two = encryptString(A, 'GSTIN 33ABCDE1234F1Z5');
    expect(one).not.toBe(two);
    expect(one).not.toContain('GSTIN');
    expect(decryptString(A, one)).toBe('GSTIN 33ABCDE1234F1Z5');
  });
  it('cannot be decrypted with another company key and detects tampering', () => {
    const blob = encryptBuffer(A, Buffer.from('confidential contract'));
    expect(() => decryptBuffer(B, blob)).toThrow();
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] ^= 1;
    expect(() => decryptBuffer(A, tampered)).toThrow();
    expect(decryptBuffer(A, blob).toString()).toBe('confidential contract');
  });
});
