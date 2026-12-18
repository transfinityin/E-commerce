import { describe, expect, it } from 'vitest';
import { addDays, canonicalJson, daysBetween, endOfMonth, hashPayload, parseCsv, pctChange, roleAtLeast, round2, slugify, startOfMonth, todayInTz, isDepartmentId, DEPARTMENTS } from './index';

describe('shared utilities', () => {
  it('canonicalJson and hashPayload are independent of key order, so an approval scope always hashes the same', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[3,{"y":2,"z":1}]},"b":1}');
    expect(hashPayload({ to: 'a@b.c', body: 'x' })).toBe(hashPayload({ body: 'x', to: 'a@b.c' }));
    expect(hashPayload({ to: 'a@b.c', body: 'x' })).not.toBe(hashPayload({ to: 'a@b.c', body: 'y' }));
    expect(hashPayload({})).toMatch(/^[0-9a-f]{64}$/);
  });

  it('parses CSV with quotes, escaped quotes, CRLF, BOM and blank lines', () => {
    const rows = parseCsv('\uFEFFDate, Amount ,Description\r\n2026-12-01,1200.50,"Cotton, 20m"\r\n\r\n2026-12-02,300,"He said ""ok"""\n');
    expect(rows).toEqual([
      { date: '2026-12-01', amount: '1200.50', description: 'Cotton, 20m' },
      { date: '2026-12-02', amount: '300', description: 'He said "ok"' },
    ]);
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('only,header')).toEqual([]);
  });

  it('does money and percentage arithmetic without float noise', () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(0.1 + 0.2)).toBe(0.3);
    expect(pctChange(120, 100)).toBe(20);
    expect(pctChange(80, 100)).toBe(-20);
    expect(pctChange(50, 0)).toBeNull();
  });

  it('handles business dates', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(startOfMonth('2026-12-17')).toBe('2026-12-01');
    expect(endOfMonth('2026-02-10')).toBe('2026-02-28');
    expect(daysBetween('2026-12-01', '2026-12-17')).toBe(16);
    // 20:00 UTC is already the next day in India.
    expect(todayInTz('Asia/Kolkata', new Date('2026-12-17T20:00:00Z'))).toBe('2026-12-18');
    expect(todayInTz('America/New_York', new Date('2026-12-17T03:00:00Z'))).toBe('2026-12-16');
  });

  it('slugifies company names and knows the 16 departments and the role order', () => {
    expect(slugify('  Kovai Threads & Co. (Pvt) Ltd ')).toBe('kovai-threads-co-pvt-ltd');
    expect(slugify('தமிழ்')).toBe('company');
    expect(DEPARTMENTS.length).toBe(16);
    expect(isDepartmentId('hr')).toBe(true);
    expect(isDepartmentId('nope')).toBe(false);
    expect(roleAtLeast('admin', 'manager')).toBe(true);
    expect(roleAtLeast('employee', 'manager')).toBe(false);
  });
});
