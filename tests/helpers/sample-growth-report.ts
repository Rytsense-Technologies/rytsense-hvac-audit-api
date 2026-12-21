/**
 * Writes sample growth report PDFs from fictional data, to review the design locally.
 * No database, network or environment variables are used.
 *
 *   npx tsx tests/helpers/sample-growth-report.ts <output folder>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { buildGrowthReport, type GrowthInputs } from '../../src/services/growth/build';
import { renderGrowthPdf } from '../../src/services/growth/pdf';
import { BRANDING, inputs, NO_GOOGLE, rival } from './growth-fixtures';

const LONG = 'The Extraordinarily Long-Named Northside Heating, Cooling, Ventilation, Refrigeration & Indoor Air Quality Company of Greater Central Ohio LLC';
const samples: Record<string, GrowthInputs> = {
  'a-complete': inputs(),
  'b-no-google': inputs({ audit: { ...NO_GOOGLE, submittedCompany: 'Northside Heating & Cooling' }, rows: inputs().rows.filter((r) => !['F02', 'F08', 'F09', 'F29'].includes(r.check_id)), rivals: [] }),
  'd-crawler-failed': inputs({ profile: null, rows: inputs().rows.filter((r) => ['F02', 'F08', 'F09', 'F29'].includes(r.check_id)) }),
  'e-one-competitor': inputs({ rivals: [rival()] }),
  'x-long-names': inputs({ audit: { businessName: LONG, website: `https://www.northside-heating-cooling-and-refrigeration-of-central-ohio.example/${'very-long-path/'.repeat(12)}` }, rivals: [rival({ name: LONG }), rival({ name: 'Überhitzung “Wärme” 暖房 Co' }), rival()] }),
};

async function main() {
  const out = process.argv[2];
  if (!out) throw new Error('Usage: npx tsx tests/helpers/sample-growth-report.ts <output folder>');
  mkdirSync(out, { recursive: true });
  for (const [name, input] of Object.entries(samples)) {
    writeFileSync(path.join(out, `${name}.pdf`), await renderGrowthPdf(buildGrowthReport(input, new Date('2026-12-20T10:05:00Z')), BRANDING));
    console.log(`${name}.pdf`);
  }
}
void main();
