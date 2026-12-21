/**
 * SQL for the AI visibility spend controls (migration 0004):
 *   - a daily budget of audits allowed to make paid AI visibility calls (ai_visibility_runs);
 *   - recent stored answers for the same audit or Google place, reused instead of new calls.
 */
import type { Pool } from 'pg';

import { withTransaction, type Queryable } from '../db/pool';
import type { ReusableAiAnswer } from '../services/ai-visibility.service';
import { advisoryLockKey, sha256Hex } from '../utils/crypto';
import type { AiEngine } from './ai-answers.repository';

/** Serialises budget checks so two workers cannot both take the last slot of the day. */
const DAILY_BUDGET_LOCK_KEY = advisoryLockKey(sha256Hex('ai_visibility_runs:daily_budget:v1'));
const TODAY_UTC = "(now() AT TIME ZONE 'UTC')::date";

export interface DailyBudgetDecision {
  allowed: boolean;
  /** Runs counted today (UTC), including this one when it was allowed. */
  used: number;
  limit: number;
}

/**
 * Take one slot of today's budget for `auditId`. An audit that already holds a slot today
 * (a retry, or a re-enrichment) is allowed again without using another one.
 */
export async function reserveDailyAiVisibilityRun(pool: Pool, auditId: string, dailyLimit: number): Promise<DailyBudgetDecision> {
  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [DAILY_BUDGET_LOCK_KEY]);
    const { rows } = await client.query<{ already: boolean | null; used: string }>(
      `SELECT bool_or(audit_id = $1) AS already, count(*) AS used FROM ai_visibility_runs WHERE run_day = ${TODAY_UTC}`,
      [auditId],
    );
    const used = Number(rows[0]?.used ?? 0);
    if (rows[0]?.already === true) return { allowed: true, used, limit: dailyLimit };
    if (used >= dailyLimit) return { allowed: false, used, limit: dailyLimit };
    await client.query(`INSERT INTO ai_visibility_runs (audit_id, run_day) VALUES ($1, ${TODAY_UTC}) ON CONFLICT DO NOTHING`, [auditId]);
    return { allowed: true, used: used + 1, limit: dailyLimit };
  });
}

/**
 * Newest stored answer per engine and exact prompt text, from this audit or any audit of the
 * same Google place, answered within the last `withinDays` days.
 */
export async function findReusableAiAnswers(
  db: Queryable,
  params: { auditId: string; placeId: string | null; withinDays: number },
): Promise<ReusableAiAnswer[]> {
  const { rows } = await db.query<{
    engine: AiEngine;
    prompt_text: string;
    model_shown: string | null;
    answer_text: string;
    sources_cited: string[] | null;
    run_at: Date | null;
  }>(
    `SELECT DISTINCT ON (a.engine, a.prompt_text)
            a.engine, a.prompt_text, a.model_shown, a.answer_text, a.sources_cited, a.run_at
     FROM ai_answers a
     JOIN audits au ON au.id = a.audit_id
     WHERE (a.audit_id = $1 OR ($2::text IS NOT NULL AND au.place_id = $2::text))
       AND a.answer_text IS NOT NULL AND a.answer_text <> ''
       AND a.run_at > now() - make_interval(days => $3)
     ORDER BY a.engine, a.prompt_text, a.run_at DESC`,
    [params.auditId, params.placeId, params.withinDays],
  );
  return rows.map((r) => ({
    engine: r.engine,
    promptText: r.prompt_text,
    modelShown: r.model_shown,
    answerText: r.answer_text,
    sourcesCited: r.sources_cited ?? [],
    runAt: r.run_at,
  }));
}
