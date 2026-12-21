/**
 * R1 and R2 end to end: the audit.collect job with Google answers shaped like the real ones
 * seen in the production readiness review (HVAC companies listed as "General Contractor").
 */
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { loadCatalogue } from '../../src/hvac-audit/scoring';
import { createAuditCollectHandler } from '../../src/jobs/audit-collect.handler';
import { JOB_TYPES, enqueueJob } from '../../src/jobs/queue';
import { createWorker } from '../../src/jobs/worker';
import { insertAudit } from '../../src/repositories/audit.repository';
import { insertLead } from '../../src/repositories/lead.repository';
import { createGbpResolver } from '../../src/services/gbp-resolver.service';
import { createPlacesService } from '../../src/services/places.service';
import { silentLogger } from '../../src/utils/logger';
import { clearAuditData, createTestPool } from '../helpers/db';

let pool: Pool;
beforeAll(() => {
  pool = createTestPool(5);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await clearAuditData(pool);
});

const PLACE_ID = 'ChIJThermoPros01';
const HOME = { latitude: 39.96, longitude: -83.0 };
const near = (km: number) => ({ latitude: HOME.latitude + km / 111, longitude: HOME.longitude });
const GC = { primaryType: 'general_contractor', primaryTypeDisplayName: { text: 'General Contractor' }, types: ['general_contractor', 'point_of_interest', 'establishment'] };

async function seed(website: string) {
  const lead = await insertLead(pool, {
    gbpLink: 'https://maps.app.goo.gl/Xy12AbCd', noGbp: false, website, name: 'Test Owner', email: 'owner@example.test', phone: '(614) 555-0142', phoneE164: '+16145550142',
    consentText: 'I agree', consentVersion: 'v1', consentIp: '198.51.100.10', consentUserAgent: 'vitest', source: 'free audit', crmSyncStatus: 'not_configured',
  });
  const audit = await insertAudit(pool, {
    leadId: lead.id, website, gbpLink: 'https://maps.app.goo.gl/Xy12AbCd', catalogueVersion: loadCatalogue().version, statusTokenHash: 'a'.repeat(64), idempotencyKeyHash: null, submissionFingerprint: 'b'.repeat(64),
  });
  await enqueueJob(pool, { type: JOB_TYPES.auditCollect, auditId: audit.id, payload: { auditId: audit.id }, dedupeKey: `${JOB_TYPES.auditCollect}:${audit.id}` });
  return audit.id;
}

async function runCollect(businessName: string, website: string, searchPlaces: unknown[]) {
  const auditId = await seed(website);
  const queries: string[] = [];
  const placesService = createPlacesService({
    apiKey: 'test-key',
    fetchImpl: async (url, init) => {
      if (String(url).includes('searchText')) {
        queries.push(String(JSON.parse(String(init?.body)).textQuery));
        return new Response(JSON.stringify({ places: searchPlaces }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: PLACE_ID, displayName: { text: businessName }, formattedAddress: '100 Main St, Columbus, OH 43215, USA', websiteUri: website, rating: 4.9, userRatingCount: 370, location: HOME, ...GC,
          types: ['general_contractor', 'service', 'point_of_interest', 'establishment'],
          addressComponents: [{ longText: 'Columbus', shortText: 'Columbus', types: ['locality'] }, { longText: '43215', shortText: '43215', types: ['postal_code'] }],
        }),
        { status: 200 },
      );
    },
  });
  const gbpResolver = createGbpResolver({
    lookupHost: async () => ['142.250.190.46'],
    requestImpl: async () => ({ status: 302, headers: { location: `https://www.google.com/maps/place/?q=place_id:${PLACE_ID}` }, bodyText: '' }),
  });
  const worker = createWorker({ pool, logger: silentLogger, workerId: 'test-worker', handlers: { [JOB_TYPES.auditCollect]: createAuditCollectHandler({ gbpResolver, placesService }) } });
  expect(await worker.tick()).toBe(1);
  const rivals = (await pool.query<{ name: string }>('SELECT name FROM rivals WHERE audit_id = $1 ORDER BY rank', [auditId])).rows.map((r) => r.name);
  const checks = (await pool.query<{ check_id: string; status: string }>('SELECT check_id, status FROM check_results WHERE audit_id = $1', [auditId])).rows;
  const diag = (await pool.query<{ d: { rivalsStatus: string } }>('SELECT collection_diagnostics AS d FROM audits WHERE id = $1', [auditId])).rows[0]!.d;
  return { queries, rivals, checks, diag };
}

const place = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id: `ChIJ${id.padEnd(12, '0')}`, displayName: { text: name }, rating: 4.6, userRatingCount: 120, location: near(8), ...GC, ...extra });
const MIXED = [
  place('Own2', 'Thermo Pros', { websiteUri: 'https://thermopros.example/' }),
  place('Builder', 'Buckeye Construction & Remodeling'),
  place('Cloud', 'CloudTech Software Solutions', { primaryType: 'software_company', primaryTypeDisplayName: { text: 'Software company' }, types: ['software_company'] }),
  place('AirTech', 'AirTech Services'),
  place('Capital', 'Capital City Heating & Cooling'),
  place('ColsAC', 'Columbus Air Conditioning Co', { primaryType: 'plumber', primaryTypeDisplayName: { text: 'Plumber' }, types: ['plumber'] }),
  place('Westv', 'Westerville HVAC'),
  place('Fourth', 'Hilliard Heating'),
];

describe('audit.collect with real-world Google categories', () => {
  it('Thermo Pros (no HVAC word, "General Contractor"): HVAC competitors only, no category verdict', async () => {
    const r = await runCollect('Thermo Pros', 'https://thermopros.example/', MIXED);
    expect(r.queries).toEqual([expect.stringMatching(/^HVAC contractor in Columbus\b/)]);
    expect(r.rivals).toEqual(['Capital City Heating & Cooling', 'Columbus Air Conditioning Co', 'Westerville HVAC']);
    expect(r.checks.find((c) => c.check_id === 'F02')).toBeUndefined();
    expect(r.checks.find((c) => c.check_id === 'F09')?.status).toBe('Pass');
  });

  it('AirTech Services: the name does not lead to a software-company search', async () => {
    const r = await runCollect('AirTech Services', 'https://airtech.example/', MIXED);
    expect(r.queries).toEqual([expect.stringMatching(/^HVAC contractor in Columbus\b/)]);
    expect(r.rivals).not.toContain('CloudTech Software Solutions');
    expect(r.rivals).not.toContain('AirTech Services');
    expect(r.checks.find((c) => c.check_id === 'F02')).toBeUndefined();
  });

  it('no relevant competitor: none stored, and no review comparison is scored', async () => {
    const r = await runCollect('Thermo Pros', 'https://thermopros.example/', MIXED.slice(0, 4));
    expect(r.rivals).toEqual([]);
    expect(r.diag.rivalsStatus).toBe('no_results_found');
    expect(r.checks.find((c) => c.check_id === 'F08')).toBeUndefined();
  });
});
