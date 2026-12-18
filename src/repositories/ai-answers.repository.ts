/** SQL for `ai_answers` and `ai_reputation` tables. */
import type { Queryable } from '../db/pool';

export type AiEngine = 'ChatGPT' | 'Gemini' | 'Perplexity';
export type AiIntent = 'Discovery' | 'Service' | 'Urgent' | 'Local';
export type AiSentiment = 'Positive' | 'Neutral' | 'Negative';

export interface AiAnswerInput {
  promptNo: number;
  intent: AiIntent;
  promptText: string;
  engine: AiEngine;
  modelShown?: string | null;
  named: boolean;
  position: 1 | 2 | 3 | null;
  accurate: boolean | null;
  rival1Named: boolean;
  rival2Named: boolean;
  rival3Named: boolean;
  otherBusinesses?: number | null;
  sentiment?: AiSentiment | null;
  factsWrong?: string | null;
  sourcesCited?: string[];
  answerText?: string | null;
  runAt?: Date;
}

export interface AiAnswerDbRow {
  audit_id: string;
  prompt_no: number;
  intent: AiIntent;
  prompt_text: string;
  engine: AiEngine;
  model_shown: string | null;
  named: boolean;
  position: number | null;
  accurate: boolean | null;
  rival1_named: boolean;
  rival2_named: boolean;
  rival3_named: boolean;
  other_businesses: number | null;
  sentiment: AiSentiment | null;
  facts_wrong: string | null;
  sources_cited: string[];
  answer_text: string | null;
  run_at: Date | null;
}

export async function upsertAiAnswers(db: Queryable, auditId: string, answers: AiAnswerInput[]): Promise<number> {
  if (!auditId.trim()) throw new Error('auditId is required');
  for (const a of answers) {
    const pos = a.named ? (a.position ?? 3) : null;
    await db.query(
      `INSERT INTO ai_answers (
         audit_id, prompt_no, intent, prompt_text, engine, model_shown,
         named, position, accurate, rival1_named, rival2_named, rival3_named,
         other_businesses, sentiment, facts_wrong, sources_cited, answer_text, run_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       ON CONFLICT (audit_id, prompt_no, engine) DO UPDATE SET
         intent = EXCLUDED.intent,
         prompt_text = EXCLUDED.prompt_text,
         model_shown = EXCLUDED.model_shown,
         named = EXCLUDED.named,
         position = EXCLUDED.position,
         accurate = EXCLUDED.accurate,
         rival1_named = EXCLUDED.rival1_named,
         rival2_named = EXCLUDED.rival2_named,
         rival3_named = EXCLUDED.rival3_named,
         other_businesses = EXCLUDED.other_businesses,
         sentiment = EXCLUDED.sentiment,
         facts_wrong = EXCLUDED.facts_wrong,
         sources_cited = EXCLUDED.sources_cited,
         answer_text = EXCLUDED.answer_text,
         run_at = EXCLUDED.run_at`,
      [
        auditId,
        a.promptNo,
        a.intent,
        a.promptText,
        a.engine,
        a.modelShown ?? null,
        a.named,
        pos,
        a.accurate,
        a.rival1Named,
        a.rival2Named,
        a.rival3Named,
        a.otherBusinesses ?? null,
        a.sentiment ?? null,
        a.factsWrong ?? null,
        a.sourcesCited ?? [],
        a.answerText ?? null,
        a.runAt ?? new Date(),
      ],
    );
  }
  return answers.length;
}

export async function findAiAnswersByAuditId(db: Queryable, auditId: string): Promise<AiAnswerDbRow[]> {
  const { rows } = await db.query<AiAnswerDbRow>(
    `SELECT audit_id, prompt_no, intent, prompt_text, engine, model_shown,
            named, position, accurate, rival1_named, rival2_named, rival3_named,
            other_businesses, sentiment, facts_wrong, sources_cited, answer_text, run_at
     FROM ai_answers WHERE audit_id = $1 ORDER BY prompt_no ASC, engine ASC`,
    [auditId],
  );
  return rows;
}
