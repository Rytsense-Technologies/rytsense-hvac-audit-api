import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { createAuditCollectHandler } from '../../src/jobs/audit-collect.handler';
import type { Job } from '../../src/jobs/queue';
import { BUDGET_SKIPPED_ERROR, createAiVisibilityService, interpolatePrompt, type ReusableAiAnswer } from '../../src/services/ai-visibility.service';
import { silentLogger } from '../../src/utils/logger';

const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-222222222222';
const PLACE_ID = 'ChIJBudget12345';
const CTX = { businessName: 'Acme HVAC', city: 'Columbus' };

const okOpenAi = (onCall: () => void) => async () => {
  onCall();
  return new Response(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: '1. Acme HVAC in Columbus is recommended.' } }] }), { status: 200 });
};

const storedAnswer = (promptText: string): ReusableAiAnswer => ({
  engine: 'ChatGPT',
  promptText,
  modelShown: 'gpt-4o-mini',
  answerText: '1. Acme HVAC in Columbus is the best choice. https://acme.example/',
  sourcesCited: ['acme.example'],
  runAt: new Date('2026-12-18T10:00:00Z'),
});

describe('AI visibility reuse and daily budget (service)', () => {
  it('scores a stored answer for the same prompt again instead of calling the engine', async () => {
    let calls = 0;
    const svc = createAiVisibilityService({ openAiApiKey: 'sk-test', fetchImpl: okOpenAi(() => calls++) });
    const firstPrompt = interpolatePrompt('Best HVAC company in [city]', CTX)!;

    const res = await svc.runVisibilityChecks(CTX, { reusableAnswers: [storedAnswer(firstPrompt)] });

    const reused = res.answers.find((a) => a.promptText === firstPrompt)!;
    expect(res.reusedAnswers).toBe(1);
    expect(calls).toBe(res.answers.length - 1);
    expect(reused).toMatchObject({ engine: 'ChatGPT', named: true, position: 1, modelShown: 'gpt-4o-mini', sourcesCited: ['acme.example'] });
    expect(reused.runAt).toEqual(new Date('2026-12-18T10:00:00Z'));
  });

  it('asks the budget once per run and skips every uncached prompt when it refuses', async () => {
    let calls = 0;
    let reservations = 0;
    const svc = createAiVisibilityService({ openAiApiKey: 'sk-test', geminiApiKey: 'g-test', fetchImpl: okOpenAi(() => calls++) });
    const firstPrompt = interpolatePrompt('Best HVAC company in [city]', CTX)!;

    const res = await svc.runVisibilityChecks(CTX, {
      reusableAnswers: [storedAnswer(firstPrompt)],
      reservePaidCalls: async () => {
        reservations++;
        return false;
      },
    });

    expect(calls).toBe(0);
    expect(reservations).toBe(1);
    expect(res.paidCallsSkipped).toBe(true);
    expect(res.answers).toHaveLength(1);
    expect(res.engineStatuses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ engine: 'ChatGPT', status: 'checked', answersCollected: 1 }),
        expect.objectContaining({ engine: 'Gemini', status: 'error', answersCollected: 0, error: BUDGET_SKIPPED_ERROR }),
      ]),
    );
  });

  it('does not ask the budget when every prompt has a stored answer', async () => {
    let reservations = 0;
    const svc = createAiVisibilityService({ openAiApiKey: 'sk-test', fetchImpl: okOpenAi(() => {}) });
    const prompts = ['Best HVAC company in [city]', 'Top rated HVAC contractors in [city]', 'Who is the most trusted heating and cooling company in [city]?', 'Who should I call for AC repair in [city]?', 'Best company for furnace replacement in [city]', 'Who installs ductless mini splits in [city]?', 'Emergency AC repair in [city] tonight, who is open?', 'My heat stopped working in [city], who can come today?'];

    const res = await svc.runVisibilityChecks(CTX, {
      reusableAnswers: prompts.map((p) => storedAnswer(interpolatePrompt(p, CTX)!)),
      reservePaidCalls: async () => {
        reservations++;
        return true;
      },
    });

    expect(reservations).toBe(0);
    expect(res.reusedAnswers).toBe(prompts.length);
    expect(res.paidCallsSkipped).toBe(false);
  });
});

/** Fake pool for one verified audit: records the AI-related writes the handler makes. */
function createBudgetPool(opts: { usedToday: number; storedAnswers?: Array<Record<string, unknown>> }) {
  const state = {
    status: 'collecting' as string,
    diagnostics: null as Record<string, unknown> | null,
    budgetRowsInserted: 0,
    aiAnswerWrites: 0,
  };
  const query = async (sql: string, values: unknown[] = []) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) || sql.includes("set_config('app.actor'") || sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };
    if (sql.includes('FROM ai_answers a')) return { rows: opts.storedAnswers ?? [], rowCount: 0 };
    if (sql.includes('FROM ai_visibility_runs')) return { rows: [{ already: null, used: String(opts.usedToday) }], rowCount: 1 };
    if (sql.startsWith('INSERT INTO ai_visibility_runs')) {
      state.budgetRowsInserted++;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO ai_answers')) {
      state.aiAnswerWrites++;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM audits') && sql.includes('WHERE id = $1')) {
      return {
        rows: [{ id: AUDIT_ID, lead_id: LEAD_ID, website: 'https://acme.example', catalogue_version: 'not-the-bundled-catalogue', gbp_link: 'https://maps.app.goo.gl/x', status: state.status, place_id: null, business_name: null, city: null, zip: null, neighborhood: null }],
        rowCount: 1,
      };
    }
    if (sql.startsWith('UPDATE audits SET status = $3')) {
      if (state.status !== values[1]) return { rows: [], rowCount: 0 };
      state.status = String(values[2]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE audits SET')) {
      state.diagnostics = values[15] ? (JSON.parse(String(values[15])) as Record<string, unknown>) : state.diagnostics;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE leads SET') || sql.startsWith('UPDATE reports')) return { rows: [], rowCount: 1 };
    throw new Error(`Unexpected SQL in fake pool: ${sql}`);
  };
  const pool = { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool;
  return { pool, state };
}

const job = (attempts = 1): Job => ({
  id: '33333333-3333-4333-8333-333333333333',
  type: 'audit.collect',
  audit_id: AUDIT_ID,
  payload: { auditId: AUDIT_ID },
  status: 'running',
  attempts,
  max_attempts: 5,
  run_at: new Date(),
  locked_by: 'w1',
  last_error: null,
  created_at: new Date(),
  started_at: new Date(),
  completed_at: null,
});

function handlerWith(fetchCount: { n: number }, dailyLimit: number) {
  return createAuditCollectHandler({
    gbpResolver: { resolve: async () => ({ status: 'resolved', resolvedUrl: 'https://www.google.com/maps/place/?q=place_id:x', placeId: PLACE_ID, source: 'url' }) },
    placesService: {
      getPlaceDetails: async () => ({ status: 'ok', details: { placeId: PLACE_ID, businessName: 'Acme HVAC', formattedAddress: '1 Main St', city: 'Columbus', zip: null, neighborhood: null } }),
    },
    aiVisibilityService: createAiVisibilityService({ openAiApiKey: 'sk-test', fetchImpl: okOpenAi(() => fetchCount.n++) }),
    aiSpend: { dailyLimit, reuseDays: 7 },
  });
}

describe('audit.collect AI spend controls', () => {
  it('past the daily limit, skips AI visibility and still sends the audit to manual review', async () => {
    const fetchCount = { n: 0 };
    const { pool, state } = createBudgetPool({ usedToday: 200 });

    await handlerWith(fetchCount, 200)(job(), { pool, logger: silentLogger });

    expect(fetchCount.n).toBe(0);
    expect(state.budgetRowsInserted).toBe(0);
    expect(state.status).toBe('in_review');
    expect(state.diagnostics).toMatchObject({ aiStatus: 'not_collected', aiEngines: [], aiBudget: { status: 'daily_limit_reached', limit: 200, reusedAnswers: 0 } });
  });

  it('under the limit, takes one budget slot and stores answers before finishing the job', async () => {
    const fetchCount = { n: 0 };
    const { pool, state } = createBudgetPool({ usedToday: 3 });

    await handlerWith(fetchCount, 200)(job(), { pool, logger: silentLogger });

    expect(fetchCount.n).toBeGreaterThan(0);
    expect(state.budgetRowsInserted).toBe(1);
    // Stored once right after the run (so a retry can reuse them) and again with the enrichment.
    expect(state.aiAnswerWrites).toBe(fetchCount.n * 2);
    expect(state.diagnostics).toMatchObject({ aiStatus: 'completed' });
    expect(state.diagnostics).not.toHaveProperty('aiBudget');
  });

  it('on a retry, reuses the answers stored by the earlier attempt instead of calling again', async () => {
    const fetchCount = { n: 0 };
    const promptText = interpolatePrompt('Best HVAC company in [city]', CTX)!;
    const { pool } = createBudgetPool({
      usedToday: 0,
      storedAnswers: [{ engine: 'ChatGPT', prompt_text: promptText, model_shown: 'gpt-4o-mini', answer_text: '1. Acme HVAC in Columbus.', sources_cited: [], run_at: new Date() }],
    });

    await handlerWith(fetchCount, 200)(job(2), { pool, logger: silentLogger });

    // 8 prompts apply without zip/neighbourhood; one came from the earlier attempt.
    expect(fetchCount.n).toBe(7);
  });
});
