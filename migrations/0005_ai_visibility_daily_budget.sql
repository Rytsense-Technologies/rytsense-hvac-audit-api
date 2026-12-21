-- 0004: Daily budget for paid AI visibility runs, and lookups for reusing recent answers.
-- POST /api/v1/audits is public, and each audit.collect run can make about 30 paid LLM calls.
-- Additive only: no existing column, constraint or row is changed.

-- One row per audit per UTC day on which audit.collect was allowed to make paid AI visibility
-- calls for it. Retries and re-enrichment of the same audit on the same day reuse the row, so
-- they are counted once. The worker counts today's rows against AI_VISIBILITY_DAILY_LIMIT.
CREATE TABLE ai_visibility_runs (
  audit_id   uuid NOT NULL REFERENCES audits (id) ON DELETE CASCADE,
  run_day    date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (audit_id, run_day)
);
CREATE INDEX ai_visibility_runs_day_idx ON ai_visibility_runs (run_day);

-- Recent answers for the same Google place are reused instead of asking the engines again.
CREATE INDEX audits_place_id_idx ON audits (place_id) WHERE place_id IS NOT NULL;
CREATE INDEX ai_answers_audit_run_at_idx ON ai_answers (audit_id, run_at DESC);
