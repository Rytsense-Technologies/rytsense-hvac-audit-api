/**
 * Milestone 1 is complete and must not change. These are the SHA-256 hashes (line endings
 * normalised to LF) of the files as supplied in hvac-audit.zip, which are also byte-identical
 * to rytsense-site-nextjs/lib/hvac-audit. If this test fails, a Milestone 1 file was edited:
 * revert it, or get explicit approval and update the hash with a note explaining why.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../src/hvac-audit');
const EXPECTED: Record<string, string> = {
  'scoring.ts': '75701dd9a04380f34c74c6fc5c6f1bed6626b254c9769ec74213e08648adfb5b',
  'config/checks.json': 'a348310854df18a702fea0c2d56f9b194777d009ddd5f69bd5767abac13469a5',
  'config/ai_prompts.json': '7590be9ee692e96b69c33fb06e711b206fe2c1b83caeee7ef3715d571e7e6f21',
  'config/report_rules.json': 'fc6af57f209e9039f14ec761266fd422e6a76a880b3b05911b2f9970355ce2c4',
  'config/directories.json': '6ce40fa40a1d7ddcc8ace45171f7396c00a1418fe5743134dc828b02f65ad9e4',
  '__tests__/scoring.test.ts': 'ae5ca9be9108b0087c8fd4687afbe2eb5dfd0a3af4898637319ac13547c90915',
  '__tests__/acceptance.json': '6e4f049b2063091f60c151d10f610eefcfed3f8a62b8578aeb7022169530ab7a',
};

describe('Milestone 1 files are unchanged', () => {
  it.each(Object.entries(EXPECTED))('%s matches the supplied original', (file, hash) => {
    const text = readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
    expect(createHash('sha256').update(text).digest('hex')).toBe(hash);
  });
});
