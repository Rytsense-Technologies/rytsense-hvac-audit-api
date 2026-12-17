/** Integration tests for M3.1 audit.collect worker handler and PostgreSQL persistence. */
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createAuditCollectHandler } from '../../src/jobs/audit-collect.handler';
import { JOB_TYPES, enqueueJob, type Job } from '../../src/jobs/queue';
import { createWorker } from '../../src/jobs/worker';
import { insertAudit } from '../../src/repositories/audit.repository';
import { insertLead } from '../../src/repositories/lead.repository';
import { createGbpResolver, type TransportResponse } from '../../src/services/gbp-resolver.service';
import { createPlacesService } from '../../src/services/places.service';
import { silentLogger } from '../../src/utils/logger';
import { clearAuditData, createTestPool } from '../helpers/db';
import { loadCatalogue } from '../../src/hvac-audit/scoring';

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

async function seedAudit(gbpLink: string | null) {
  const lead = await insertLead(pool, {
    gbpLink,
    noGbp: gbpLink === null,
    website: 'https://northsidehvac.example/',
    name: 'Jane Owner',
    email: 'jane@northsidehvac.example',
    phone: '(614) 555-0142',
    phoneE164: '+16145550142',
    consentText: 'I agree',
    consentVersion: 'v1',
    consentIp: '198.51.100.10',
    consentUserAgent: 'vitest',
    source: 'free audit',
    crmSyncStatus: 'not_configured',
  });
  const audit = await insertAudit(pool, {
    leadId: lead.id,
    website: 'https://northsidehvac.example/',
    gbpLink,
    catalogueVersion: loadCatalogue().version,
    statusTokenHash: 'a'.repeat(64),
    idempotencyKeyHash: null,
    submissionFingerprint: 'b'.repeat(64),
  });
  const job = (await enqueueJob(pool, {
    type: JOB_TYPES.auditCollect,
    auditId: audit.id,
    payload: { auditId: audit.id },
    dedupeKey: `${JOB_TYPES.auditCollect}:${audit.id}`,
  }))!;
  return { leadId: lead.id, auditId: audit.id, jobId: job.id };
}

function okTransport(location: string): Promise<TransportResponse> {
  return Promise.resolve({ status: 302, headers: { location }, bodyText: '' });
}

describe('audit.collect integration', () => {
  it('1 & 10: enriches lead and audit from Places API while preserving lead contact name', async () => {
    const { leadId, auditId, jobId } = await seedAudit('https://maps.app.goo.gl/Xy12AbCd');
    const unknownJob = (await enqueueJob(pool, { type: 'other.unknown' }))!;

    const gbpResolver = createGbpResolver({
      lookupHost: async () => ['142.250.190.46'],
      requestImpl: async () => okTransport('https://www.google.com/maps/place/?q=place_id:ChIJNorthside12345'),
    });
    const placesService = createPlacesService({
      apiKey: 'test-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            id: 'ChIJNorthside12345',
            displayName: { text: 'Northside Heating & Cooling' },
            formattedAddress: '123 Main St, Columbus, OH 43215, USA',
            addressComponents: [
              { longText: 'Columbus', shortText: 'Columbus', types: ['locality'] },
              { longText: '43215', shortText: '43215', types: ['postal_code'] },
              { longText: 'Short North', shortText: 'Short North', types: ['neighborhood'] },
              { longText: 'United States', shortText: 'US', types: ['country'] },
            ],
          }),
          { status: 200 },
        ),
    });

    const worker = createWorker({
      pool,
      logger: silentLogger,
      workerId: 'test-worker',
      handlers: { [JOB_TYPES.auditCollect]: createAuditCollectHandler({ gbpResolver, placesService }) },
    });

    expect(await worker.tick()).toBe(1);

    const auditRow = (await pool.query('SELECT place_id, business_name, city, zip, neighborhood, status FROM audits WHERE id = $1', [auditId])).rows[0];
    expect(auditRow).toEqual({
      place_id: 'ChIJNorthside12345',
      business_name: 'Northside Heating & Cooling',
      city: 'Columbus',
      zip: '43215',
      neighborhood: 'Short North',
      status: 'in_review',
    });

    const leadRow = (await pool.query('SELECT name, place_id, company FROM leads WHERE id = $1', [leadId])).rows[0];
    expect(leadRow).toEqual({
      name: 'Jane Owner',
      place_id: 'ChIJNorthside12345',
      company: 'Northside Heating & Cooling',
    });

    const jobRow = (await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [jobId])).rows[0]!;
    expect(jobRow.status).toBe('succeeded');

    const unknownRow = (await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [unknownJob.id])).rows[0]!;
    expect(unknownRow.status).toBe('queued');
  });

  it('2: retries GBP transient failure and succeeds on retry', async () => {
    const { auditId, jobId } = await seedAudit('https://maps.app.goo.gl/Xy12AbCd');
    let attempt = 0;

    const worker = createWorker({
      pool,
      logger: silentLogger,
      workerId: 'test-worker',
      handlers: {
        [JOB_TYPES.auditCollect]: createAuditCollectHandler({
          gbpResolver: createGbpResolver({
            lookupHost: async () => ['142.250.190.46'],
            requestImpl: async () => {
              attempt += 1;
              if (attempt === 1) return { status: 503, headers: {}, bodyText: '' };
              return okTransport('https://www.google.com/maps/place/?q=place_id:ChIJRetryGbp12345');
            },
          }),
          placesService: createPlacesService({
            apiKey: 'test-key',
            fetchImpl: async () => new Response(JSON.stringify({ id: 'ChIJRetryGbp12345', displayName: { text: 'Retry HVAC' } }), { status: 200 }),
          }),
        }),
      },
    });

    expect(await worker.tick()).toBe(1);
    expect((await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [jobId])).rows[0]!).toMatchObject({ status: 'queued', attempts: 1 });
    expect((await pool.query('SELECT status FROM audits WHERE id = $1', [auditId])).rows[0].status).toBe('collecting');

    await pool.query('UPDATE jobs SET run_at = now() WHERE id = $1', [jobId]);
    expect(await worker.tick()).toBe(1);
    expect((await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [jobId])).rows[0]!).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect((await pool.query('SELECT status, business_name FROM audits WHERE id = $1', [auditId])).rows[0]).toEqual({
      status: 'in_review',
      business_name: 'Retry HVAC',
    });
  });

  it('3: retries Places transient failure and succeeds on retry', async () => {
    const { auditId, jobId } = await seedAudit('https://www.google.com/maps/place/?q=place_id:ChIJRetryPlaces123');
    let placesAttempt = 0;

    const worker = createWorker({
      pool,
      logger: silentLogger,
      workerId: 'test-worker',
      handlers: {
        [JOB_TYPES.auditCollect]: createAuditCollectHandler({
          gbpResolver: createGbpResolver({ lookupHost: async () => ['142.250.190.46'] }),
          placesService: createPlacesService({
            apiKey: 'test-key',
            fetchImpl: async () => {
              placesAttempt += 1;
              if (placesAttempt === 1) return new Response('rate limited', { status: 429 });
              return new Response(JSON.stringify({ id: 'ChIJRetryPlaces123', displayName: { text: 'Places Retry Co' } }), { status: 200 });
            },
          }),
        }),
      },
    });

    expect(await worker.tick()).toBe(1);
    expect((await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [jobId])).rows[0]!).toMatchObject({ status: 'queued', attempts: 1 });
    expect((await pool.query('SELECT status, place_id FROM audits WHERE id = $1', [auditId])).rows[0]).toEqual({
      status: 'collecting',
      place_id: null,
    });

    await pool.query('UPDATE jobs SET run_at = now() WHERE id = $1', [jobId]);
    expect(await worker.tick()).toBe(1);
    expect((await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [jobId])).rows[0]!).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect((await pool.query('SELECT status, business_name FROM audits WHERE id = $1', [auditId])).rows[0]).toEqual({
      status: 'in_review',
      business_name: 'Places Retry Co',
    });
  });

  it('4: missing API key retains Place ID and routes to manual review without retries', async () => {
    const { leadId, auditId, jobId } = await seedAudit('https://www.google.com/maps/place/?q=place_id:ChIJNoKey1234567');

    const worker = createWorker({
      pool,
      logger: silentLogger,
      workerId: 'test-worker',
      handlers: {
        [JOB_TYPES.auditCollect]: createAuditCollectHandler({
          gbpResolver: createGbpResolver({ lookupHost: async () => ['142.250.190.46'] }),
          placesService: createPlacesService({ apiKey: undefined }),
        }),
      },
    });

    expect(await worker.tick()).toBe(1);
    expect((await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [jobId])).rows[0]!).toMatchObject({ status: 'failed', attempts: 1 });
    expect((await pool.query('SELECT place_id, business_name, status FROM audits WHERE id = $1', [auditId])).rows[0]).toEqual({
      place_id: 'ChIJNoKey1234567',
      business_name: null,
      status: 'in_review',
    });
    expect((await pool.query('SELECT place_id, company FROM leads WHERE id = $1', [leadId])).rows[0]).toEqual({
      place_id: 'ChIJNoKey1234567',
      company: null,
    });
  });

  it('5: permanent GBP failure routes to manual review without fake details or retries', async () => {
    const { leadId, auditId, jobId } = await seedAudit('https://www.google.com/maps/place/Northside+Heating/@39.9,-83.0,15z');

    const worker = createWorker({
      pool,
      logger: silentLogger,
      workerId: 'test-worker',
      handlers: {
        [JOB_TYPES.auditCollect]: createAuditCollectHandler({
          gbpResolver: createGbpResolver({
            lookupHost: async () => ['142.250.190.46'],
            requestImpl: async () => ({ status: 200, headers: {}, bodyText: '<html>No place id</html>' }),
          }),
          placesService: createPlacesService({ apiKey: 'test-key' }),
        }),
      },
    });

    expect(await worker.tick()).toBe(1);
    expect((await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [jobId])).rows[0]!).toMatchObject({ status: 'failed', attempts: 1 });
    expect((await pool.query('SELECT place_id, business_name, status FROM audits WHERE id = $1', [auditId])).rows[0]).toEqual({
      place_id: null,
      business_name: null,
      status: 'in_review',
    });
    expect((await pool.query('SELECT name, place_id, company FROM leads WHERE id = $1', [leadId])).rows[0]).toEqual({
      name: 'Jane Owner',
      place_id: null,
      company: null,
    });
  });

  it('6, 7 & 8: skips in_review, approved, and sent audits without calling external services or mutating data', async () => {
    for (const targetStatus of ['in_review', 'approved', 'sent'] as const) {
      await clearAuditData(pool);
      const { leadId, auditId, jobId } = await seedAudit('https://www.google.com/maps/place/?q=place_id:ChIJSkip12345678');

      await pool.query("UPDATE audits SET status = 'collecting' WHERE id = $1", [auditId]);
      await pool.query("UPDATE audits SET status = 'in_review', business_name = 'Original Co' WHERE id = $1", [auditId]);
      if (targetStatus === 'approved' || targetStatus === 'sent') {
        await pool.query("UPDATE audits SET status = 'approved', approved_at = now() WHERE id = $1", [auditId]);
      }
      if (targetStatus === 'sent') {
        await pool.query("UPDATE audits SET status = 'sent', sent_at = now() WHERE id = $1", [auditId]);
      }

      let calledExternal = false;
      const worker = createWorker({
        pool,
        logger: silentLogger,
        workerId: 'test-worker',
        handlers: {
          [JOB_TYPES.auditCollect]: createAuditCollectHandler({
            gbpResolver: {
              resolve: async () => {
                calledExternal = true;
                return { status: 'manual_review', reason: 'missing_gbp_link', resolvedUrl: null, detail: 'nope' };
              },
            },
            placesService: {
              getPlaceDetails: async () => {
                calledExternal = true;
                return { status: 'api_key_missing' };
              },
            },
          }),
        },
      });

      expect(await worker.tick()).toBe(1);
      expect(calledExternal).toBe(false);
      expect((await pool.query('SELECT status, business_name FROM audits WHERE id = $1', [auditId])).rows[0]).toEqual({
        status: targetStatus,
        business_name: 'Original Co',
      });
      expect((await pool.query('SELECT name FROM leads WHERE id = $1', [leadId])).rows[0]).toEqual({ name: 'Jane Owner' });
      expect((await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [jobId])).rows[0]!.status).toBe('succeeded');
    }
  });

  it('9: concurrent status transition does not overwrite newer status or apply partial updates', async () => {
    const { leadId, auditId, jobId } = await seedAudit('https://www.google.com/maps/place/?q=place_id:ChIJRace12345678');

    const worker = createWorker({
      pool,
      logger: silentLogger,
      workerId: 'test-worker',
      handlers: {
        [JOB_TYPES.auditCollect]: createAuditCollectHandler({
          gbpResolver: createGbpResolver({ lookupHost: async () => ['142.250.190.46'] }),
          placesService: createPlacesService({
            apiKey: 'test-key',
            fetchImpl: async () => {
              // Simulate another actor moving the audit to in_review -> approved while Places API is in flight.
              await pool.query("UPDATE audits SET status = 'in_review' WHERE id = $1", [auditId]);
              await pool.query("UPDATE audits SET status = 'approved', approved_at = now() WHERE id = $1", [auditId]);
              return new Response(JSON.stringify({ id: 'ChIJRace12345678', displayName: { text: 'Race Co' } }), { status: 200 });
            },
          }),
        }),
      },
    });

    expect(await worker.tick()).toBe(1);
    expect((await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [jobId])).rows[0]!).toMatchObject({ status: 'failed', attempts: 1 });
    expect((await pool.query('SELECT status, place_id, business_name FROM audits WHERE id = $1', [auditId])).rows[0]).toEqual({
      status: 'approved',
      place_id: null,
      business_name: null,
    });
    expect((await pool.query('SELECT place_id, company FROM leads WHERE id = $1', [leadId])).rows[0]).toEqual({
      place_id: null,
      company: null,
    });
  });
});
