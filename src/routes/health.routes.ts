/**
 * GET /healthz  liveness: the process is up. No database call, so a database outage does
 *               not make Render restart a healthy process.
 * GET /readyz   readiness: database reachable, all migrations applied, catalogue seeded.
 */
import { Router } from 'express';
import type { Pool } from 'pg';

import { getMigrationStatus, type MigrationFile } from '../db/migrator';
import type { Logger } from '../utils/logger';

type CheckState = 'ok' | 'failed' | 'skipped';

export function healthRoutes(deps: { pool: Pool; logger: Logger; catalogueVersion: string; migrationFiles: MigrationFile[] }): Router {
  const router = Router();

  router.get('/healthz', (_req, res) => {
    res.json({ success: true, message: 'OK', data: { status: 'ok', uptimeSeconds: Math.round(process.uptime()) } });
  });

  router.get('/readyz', async (_req, res) => {
    const checks: Record<'database' | 'migrations' | 'catalogue', CheckState> = { database: 'skipped', migrations: 'skipped', catalogue: 'skipped' };
    try {
      await deps.pool.query('SELECT 1');
      checks.database = 'ok';
      const migrations = await getMigrationStatus(deps.pool, deps.migrationFiles);
      checks.migrations = migrations.pending.length === 0 ? 'ok' : 'failed';
      const cat = await deps.pool.query('SELECT 1 FROM catalogue_versions WHERE version = $1', [deps.catalogueVersion]);
      checks.catalogue = cat.rowCount === 1 ? 'ok' : 'failed';
    } catch (err) {
      if (checks.database === 'skipped') checks.database = 'failed';
      else if (checks.migrations === 'skipped') checks.migrations = 'failed';
      else checks.catalogue = 'failed';
      deps.logger.warn('readiness check failed', { checks, err });
    }
    const ready = Object.values(checks).every((c) => c === 'ok');
    res.setHeader('Cache-Control', 'no-store');
    res.status(ready ? 200 : 503).json({ success: ready, message: ready ? 'Ready.' : 'Not ready.', data: { checks } });
  });

  return router;
}
