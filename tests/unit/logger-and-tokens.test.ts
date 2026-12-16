import { describe, expect, it } from 'vitest';

import { hashToken, hexDigestsEqual, newToken } from '../../src/utils/crypto';
import { createLogger, redact } from '../../src/utils/logger';

describe('logger redaction', () => {
  it('redacts personal data and secrets at any depth', () => {
    const out = redact({ email: 'a@b.com', phone: '614', name: 'Dana', nested: { authorization: 'Bearer x', DATABASE_URL: 'postgres://u:p@h/d', ok: 1 }, list: [{ token: 't' }] });
    expect(out).toEqual({ email: '[redacted]', phone: '[redacted]', name: '[redacted]', nested: { authorization: '[redacted]', DATABASE_URL: '[redacted]', ok: 1 }, list: [{ token: '[redacted]' }] });
  });

  it('scrubs postgres URLs inside messages and errors', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'info', write: (l) => lines.push(l) });
    log.error('connect failed postgres://user:pw@ep.neon.tech/db', { err: new Error('bad postgresql://user:pw@host/db') });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('pw@');
    expect(lines[0]).toContain('postgres://[redacted]');
  });

  it('respects the log level', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'warn', write: (l) => lines.push(l) });
    log.info('hidden');
    log.warn('shown');
    expect(lines.map((l) => JSON.parse(l).msg)).toEqual(['shown']);
  });
});

describe('status tokens', () => {
  it('are 256-bit, unique, and stored only as a hash', () => {
    const a = newToken();
    const b = newToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(a)).not.toContain(a);
    expect(hexDigestsEqual(hashToken(a), hashToken(a))).toBe(true);
    expect(hexDigestsEqual(hashToken(a), hashToken(b))).toBe(false);
    expect(hexDigestsEqual('', '')).toBe(false);
  });
});
