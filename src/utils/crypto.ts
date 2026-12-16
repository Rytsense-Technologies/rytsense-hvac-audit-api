import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const sha256Hex = (input: string): string => createHash('sha256').update(input, 'utf8').digest('hex');

/** An unguessable bearer token: 32 random bytes (256 bits), base64url. Only its hash is stored. */
export const newToken = (): string => randomBytes(32).toString('base64url');

/** Hash for storing a token. Tokens have 256 bits of entropy, so a fast hash is sufficient. */
export const hashToken = (token: string): string => sha256Hex(`token:v1:${token}`);

/** Constant-time comparison of two hex digests. */
export function hexDigestsEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && ba.length > 0 && timingSafeEqual(ba, bb);
}

/**
 * Map a hex digest to a signed 64-bit integer for pg_advisory_xact_lock. Uses the first
 * 60 bits so the value always fits in a positive bigint.
 */
export const advisoryLockKey = (hexDigest: string): string => BigInt('0x' + hexDigest.slice(0, 15)).toString();
