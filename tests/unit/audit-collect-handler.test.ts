import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { createAuditCollectHandler } from '../../src/jobs/audit-collect.handler';
import type { Job } from '../../src/jobs/queue';
import { PermanentJobError } from '../../src/jobs/worker';
import { createLogger } from '../../src/utils/logger';

const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-222222222222';

interface FakeDbState {
  audit: {
    id: string;
    lead_id: string;
    gbp_link: string | null;
    status: 'new' | 'collecting' | 'in_review' | 'approved' | 'sent';
    place_id: string | null;
    business_name: string | null;
    city: string | null;
    zip: string | null;
    neighborhood: string | null;
  };
  lead: {
    id: string;
    name: string;
    place_id: string | null;
    company: string | null;
  };
  actors: string[];
}

function createFakePool(state: FakeDbState, opts: { simulateConcurrentMoveTo?: FakeDbState['audit']['status'] } = {}): Pool {
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("set_config('app.actor'")) {
      state.actors.push(String(values[0]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM audits') && sql.includes('WHERE id = $1')) {
  return values[0] === state.audit.id
    ? {
        rows: [
          {
            ...state.audit,
            website: 'https://example.com',
            catalogue_version: 'final-2026-12-11',
          },
        ],
        rowCount: 1,
      }
    : { rows: [], rowCount: 0 };
}
    if (sql.startsWith('UPDATE audits SET status = $3')) {
      if (opts.simulateConcurrentMoveTo && values[1] === 'collecting' && values[2] === 'in_review') {
        state.audit.status = opts.simulateConcurrentMoveTo;
        return { rows: [], rowCount: 0 };
      }
      if (state.audit.id === values[0] && state.audit.status === values[1]) {
        state.audit.status = values[2] as FakeDbState['audit']['status'];
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('UPDATE audits SET')) {
      if (state.audit.id !== values[0]) return { rows: [], rowCount: 0 };
      state.audit.place_id = (values[1] as string | null) ?? state.audit.place_id;
      state.audit.business_name = (values[2] as string | null) ?? state.audit.business_name;
      state.audit.city = (values[3] as string | null) ?? state.audit.city;
      state.audit.zip = (values[4] as string | null) ?? state.audit.zip;
      state.audit.neighborhood = (values[5] as string | null) ?? state.audit.neighborhood;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE leads SET')) {
      if (state.lead.id !== values[0]) return { rows: [], rowCount: 0 };
      state.lead.place_id = (values[1] as string | null) ?? state.lead.place_id;
      state.lead.company = (values[2] as string | null) ?? state.lead.company;
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL in fake pool: ${sql}`);
  };

  return {
    query,
    connect: async () => ({ query, release: () => {} }),
  } as unknown as Pool;
}

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    type: 'audit.collect',
    audit_id: AUDIT_ID,
    payload: { auditId: AUDIT_ID },
    status: 'running',
    attempts: 1,
    max_attempts: 5,
    run_at: new Date(),
    locked_by: 'w1',
    last_error: null,
    created_at: new Date(),
    started_at: new Date(),
    completed_at: null,
    ...overrides,
  };
}

describe('createAuditCollectHandler', () => {
  it('enriches audit and lead with verified Places data and preserves contact name', async () => {
    const state: FakeDbState = {
      audit: {
        id: AUDIT_ID,
        lead_id: LEAD_ID,
        gbp_link: 'https://maps.app.goo.gl/Xy12AbCd',
        status: 'new',
        place_id: null,
        business_name: null,
        city: null,
        zip: null,
        neighborhood: null,
      },
      lead: { id: LEAD_ID, name: 'Jane Owner', place_id: null, company: null },
      actors: [],
    };
    const logs: string[] = [];
    const logger = createLogger({ level: 'info', write: (line) => logs.push(line) });

    const handler = createAuditCollectHandler({
      gbpResolver: {
        resolve: async () => ({
          status: 'resolved',
          resolvedUrl: 'https://www.google.com/maps/place/?q=place_id:ChIJVerified12345',
          placeId: 'ChIJVerified12345',
          source: 'url',
        }),
      },
      placesService: {
        getPlaceDetails: async () => ({
          status: 'ok',
          details: {
            placeId: 'ChIJVerified12345',
            businessName: 'Northside Heating & Cooling',
            formattedAddress: '123 Main St, Columbus, OH 43215, USA',
            city: 'Columbus',
            zip: '43215',
            neighborhood: 'Short North',
          },
        }),
      },
    });

    await handler(makeJob(), { pool: createFakePool(state), logger });

    expect(state.audit).toMatchObject({
      status: 'in_review',
      place_id: 'ChIJVerified12345',
      business_name: 'Northside Heating & Cooling',
      city: 'Columbus',
      zip: '43215',
      neighborhood: 'Short North',
    });
    expect(state.lead).toEqual({
      id: LEAD_ID,
      name: 'Jane Owner',
      place_id: 'ChIJVerified12345',
      company: 'Northside Heating & Cooling',
    });
    expect(state.actors).toEqual(['worker:audit.collect:started', 'worker:audit.collect:verified']);
    expect(logs.join('\n')).toContain('ChIJVerified12345');
  });

  it('retains Place ID and throws PermanentJobError when GOOGLE_PLACES_API_KEY is missing', async () => {
    const state: FakeDbState = {
      audit: {
        id: AUDIT_ID,
        lead_id: LEAD_ID,
        gbp_link: 'https://www.google.com/maps/place/?q=place_id:ChIJVerified12345',
        status: 'new',
        place_id: null,
        business_name: null,
        city: null,
        zip: null,
        neighborhood: null,
      },
      lead: { id: LEAD_ID, name: 'Jane Owner', place_id: null, company: null },
      actors: [],
    };

    const handler = createAuditCollectHandler({
      gbpResolver: {
        resolve: async () => ({
          status: 'resolved',
          resolvedUrl: 'https://www.google.com/maps/place/?q=place_id:ChIJVerified12345',
          placeId: 'ChIJVerified12345',
          source: 'url',
        }),
      },
      placesService: {
        getPlaceDetails: async () => ({ status: 'api_key_missing' }),
      },
    });

    await expect(handler(makeJob(), { pool: createFakePool(state), logger: createLogger({ level: 'silent' }) })).rejects.toBeInstanceOf(
      PermanentJobError,
    );
    expect(state.audit.status).toBe('in_review');
    expect(state.audit.place_id).toBe('ChIJVerified12345');
    expect(state.audit.business_name).toBeNull();
    expect(state.lead.place_id).toBe('ChIJVerified12345');
    expect(state.lead.company).toBeNull();
  });

  it.each(['in_review', 'approved', 'sent'] as const)('skips %s audits without calling external services or mutating data', async (status) => {
    const state: FakeDbState = {
      audit: {
        id: AUDIT_ID,
        lead_id: LEAD_ID,
        gbp_link: 'https://www.google.com/maps/place/?q=place_id:ChIJVerified12345',
        status,
        place_id: 'ChIJExisting12345',
        business_name: 'Existing Verified HVAC',
        city: 'Columbus',
        zip: '43215',
        neighborhood: 'Short North',
      },
      lead: { id: LEAD_ID, name: 'Jane Owner', place_id: 'ChIJExisting12345', company: 'Existing Verified HVAC' },
      actors: [],
    };

    let externalCalled = false;
    const handler = createAuditCollectHandler({
      gbpResolver: {
        resolve: async () => {
          externalCalled = true;
          return { status: 'manual_review', reason: 'missing_gbp_link', resolvedUrl: null, detail: 'should not run' };
        },
      },
      placesService: {
        getPlaceDetails: async () => {
          externalCalled = true;
          return { status: 'api_key_missing' };
        },
      },
    });

    await handler(makeJob(), { pool: createFakePool(state), logger: createLogger({ level: 'silent' }) });
    expect(externalCalled).toBe(false);
    expect(state.audit.status).toBe(status);
    expect(state.audit.business_name).toBe('Existing Verified HVAC');
    expect(state.actors).toEqual([]);
  });

  it('aborts without partial updates when updateStatus fails due to concurrent status change', async () => {
    const state: FakeDbState = {
      audit: {
        id: AUDIT_ID,
        lead_id: LEAD_ID,
        gbp_link: 'https://www.google.com/maps/place/?q=place_id:ChIJVerified12345',
        status: 'new',
        place_id: null,
        business_name: null,
        city: null,
        zip: null,
        neighborhood: null,
      },
      lead: { id: LEAD_ID, name: 'Jane Owner', place_id: null, company: null },
      actors: [],
    };

    const handler = createAuditCollectHandler({
      gbpResolver: {
        resolve: async () => ({
          status: 'resolved',
          resolvedUrl: 'https://www.google.com/maps/place/?q=place_id:ChIJVerified12345',
          placeId: 'ChIJVerified12345',
          source: 'url',
        }),
      },
      placesService: {
        getPlaceDetails: async () => ({
          status: 'ok',
          details: {
            placeId: 'ChIJVerified12345',
            businessName: 'New Name',
            formattedAddress: '123 Main St',
            city: 'Columbus',
            zip: '43215',
            neighborhood: null,
          },
        }),
      },
    });

    await expect(
      handler(makeJob(), {
        pool: createFakePool(state, { simulateConcurrentMoveTo: 'approved' }),
        logger: createLogger({ level: 'silent' }),
      }),
    ).rejects.toBeInstanceOf(PermanentJobError);

    expect(state.audit.status).toBe('approved');
    expect(state.audit.place_id).toBeNull();
    expect(state.audit.business_name).toBeNull();
    expect(state.lead.company).toBeNull();
  });

  it('throws retryable Error on transient failures', async () => {
    const state: FakeDbState = {
      audit: {
        id: AUDIT_ID,
        lead_id: LEAD_ID,
        gbp_link: 'https://maps.app.goo.gl/Xy12AbCd',
        status: 'new',
        place_id: null,
        business_name: null,
        city: null,
        zip: null,
        neighborhood: null,
      },
      lead: { id: LEAD_ID, name: 'Jane Owner', place_id: null, company: null },
      actors: [],
    };

    const handler = createAuditCollectHandler({
      gbpResolver: {
        resolve: async () => ({ status: 'transient_error', reason: 'timeout', detail: 'Timed out' }),
      },
      placesService: {
        getPlaceDetails: async () => ({ status: 'api_key_missing' }),
      },
    });

    const err = await handler(makeJob(), { pool: createFakePool(state), logger: createLogger({ level: 'silent' }) }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PermanentJobError);
    expect(state.audit.status).toBe('collecting');
  });
});
