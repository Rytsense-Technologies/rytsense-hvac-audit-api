/**
 * Periodic housekeeping in the API process (Render free plan: one process, no cron).
 *
 * Purges expired instant previews (report.repository purgeExpiredPreviews): their snapshot is
 * set to NULL and they answer 410. Audit runs that expired before anyone left contact details
 * are deleted. Runs once shortly after start, then every hour. The purge
 * is a single idempotent UPDATE, so several instances running it at once is harmless.
 */
import type { Pool } from 'pg';

import { withTransaction } from '../db/pool';
import { purgeAbandonedRuns } from '../repositories/audit-run.repository';
import { isMissingGrowthTable, purgeExpiredGrowthReports } from '../repositories/growth-report.repository';
import { purgeExpiredPreviews } from '../repositories/report.repository';
import type { Logger } from '../utils/logger';

export interface Maintenance {
  runOnce(): Promise<number>;
  stop(): void;
}

export function startMaintenance(opts: { pool: Pool; logger: Logger; intervalMs?: number; firstRunDelayMs?: number }): Maintenance {
  const log = opts.logger.child({ component: 'maintenance' });
  const runOnce = async () => {
    try {
      const purged = await purgeExpiredPreviews(opts.pool);
      const growth = await purgeExpiredGrowthReports(opts.pool).catch((err: unknown) => {
        if (!isMissingGrowthTable(err)) log.error('expired growth report purge failed', { err });
        return 0;
      });
      const runs = await withTransaction(opts.pool, (client) => purgeAbandonedRuns(client)).catch((err: unknown) => {
        log.error('abandoned audit run purge failed', { err });
        return 0;
      });
      if (runs > 0) log.info('abandoned audit runs purged', { purged: runs });
      if (growth > 0) log.info('expired growth reports purged', { purged: growth });
      if (purged > 0) log.info('expired instant previews purged', { purged });
      return purged;
    } catch (err) {
      log.error('expired preview purge failed', { err });
      return 0;
    }
  };
  const first = setTimeout(() => void runOnce(), opts.firstRunDelayMs ?? 30_000);
  const timer = setInterval(() => void runOnce(), opts.intervalMs ?? 60 * 60_000);
  first.unref();
  timer.unref();
  return {
    runOnce,
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
