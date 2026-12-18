import type { Queryable } from '../db/pool';
import type { CheckResult } from '../hvac-audit/scoring';

export type CheckResultSource = 'api' | 'crawler' | 'reviewer' | 'owner' | 'ai_run';

export interface CheckResultEvidence {
  url?: string;
  screenshot?: string;
  note?: string;
  [key: string]: unknown;
}

export interface PersistableCheckResult {
  result: CheckResult;
  source: CheckResultSource;
  evidence?: CheckResultEvidence;
  updatedBy?: string | null;
}

/**
 * Insert or update scored check results.
 *
 * The caller owns the transaction. This function deliberately does not
 * start or commit a transaction so all 45 rows can be saved atomically.
 */
export async function upsertCheckResults(
  db: Queryable,
  auditId: string,
  catalogueVersion: string,
  items: PersistableCheckResult[],
): Promise<number> {
  if (!auditId.trim()) throw new Error('auditId is required');
  if (!catalogueVersion.trim()) throw new Error('catalogueVersion is required');

  const seen = new Set<string>();

  for (const item of items) {
    if (seen.has(item.result.id)) {
      throw new Error(`Duplicate check result: ${item.result.id}`);
    }
    seen.add(item.result.id);

    const r = item.result;

    if (r.status === 'Not checked') {
      if (r.factor !== null || r.earned !== 0 || r.assessed !== 0 || r.lost !== 0) {
        throw new Error(`Invalid Not checked result for ${r.id}`);
      }
    } else {
      if (
        r.factor === null ||
        r.factor < 0 ||
        r.factor > 1 ||
        r.assessed <= 0 ||
        r.earned < 0 ||
        r.earned > r.assessed ||
        Math.abs(r.lost - (r.assessed - r.earned)) > 1e-9
      ) {
        throw new Error(`Invalid scored result for ${r.id}`);
      }
    }
  }

  for (const item of items) {
    const r = item.result;

    await db.query(
      `INSERT INTO check_results (
         audit_id,
         catalogue_version,
         check_id,
         raw_value,
         status,
         factor,
         earned,
         assessed,
         lost,
         source,
         evidence,
         updated_by
       )
       VALUES (
         $1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11::jsonb, $12
       )
       ON CONFLICT (audit_id, check_id)
       DO UPDATE SET
         raw_value = EXCLUDED.raw_value,
         status = EXCLUDED.status,
         factor = EXCLUDED.factor,
         earned = EXCLUDED.earned,
         assessed = EXCLUDED.assessed,
         lost = EXCLUDED.lost,
         source = EXCLUDED.source,
         evidence = EXCLUDED.evidence,
         updated_by = EXCLUDED.updated_by`,
      [
        auditId,
        catalogueVersion,
        r.id,
        r.value === null ? null : JSON.stringify(r.value),
        r.status,
        r.factor,
        r.earned,
        r.assessed,
        r.lost,
        item.source,
        JSON.stringify(item.evidence ?? {}),
        item.updatedBy ?? null,
      ],
    );
  }

  return items.length;
}

export interface StoredCheckResultRow {
  audit_id: string;
  catalogue_version: string;
  check_id: string;
  raw_value: unknown;
  status: 'Pass' | 'Partial' | 'Fail' | 'Not checked';
  factor: string | null;
  earned: string;
  assessed: string;
  lost: string;
  source: CheckResultSource;
  evidence: CheckResultEvidence;
  updated_by: string | null;
}

export async function findCheckResultsByAuditId(db: Queryable, auditId: string): Promise<StoredCheckResultRow[]> {
  const { rows } = await db.query<StoredCheckResultRow>(
    `SELECT audit_id, catalogue_version, check_id, raw_value, status, factor, earned, assessed, lost, source, evidence, updated_by
     FROM check_results WHERE audit_id = $1 ORDER BY check_id`,
    [auditId],
  );
  return rows;
}
