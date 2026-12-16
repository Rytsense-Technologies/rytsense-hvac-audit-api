/**
 * PostgreSQL connection pool (node-postgres) and transaction helper.
 *
 * TLS: Neon requires TLS. We strip `sslmode`/`channel_binding` from the URL and pass an
 * explicit `ssl` object instead, so the certificate is always verified
 * (rejectUnauthorized: true) rather than depending on how a given pg version interprets
 * `sslmode=require`.
 */
import { Pool, type PoolClient, type PoolConfig, type QueryResultRow } from 'pg';

import type { DatabaseSslMode, DbConfig } from '../config/env';
import type { Logger } from '../utils/logger';

/** Anything that can run a query: the pool or a client inside a transaction. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

const SSL_URL_PARAMS = ['sslmode', 'channel_binding', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat'];

export function buildPoolConfig(
  url: string,
  opts: { ssl: DatabaseSslMode; nodeEnv: DbConfig['nodeEnv']; max: number; applicationName?: string },
): PoolConfig {
  const u = new URL(url);
  const urlSslMode = u.searchParams.get('sslmode');
  for (const p of SSL_URL_PARAMS) u.searchParams.delete(p);

  let useSsl: boolean;
  if (opts.ssl === 'require') useSsl = true;
  else if (opts.ssl === 'disable') useSsl = false;
  else useSsl = opts.nodeEnv === 'production' || (urlSslMode !== null && !['disable', 'allow', 'prefer'].includes(urlSslMode));

  return {
    connectionString: u.toString(),
    ssl: useSsl ? { rejectUnauthorized: true } : false,
    max: opts.max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    query_timeout: 20_000,
    application_name: opts.applicationName ?? 'rytsense-hvac-audit-api',
  };
}

export function createPool(config: DbConfig, logger: Logger, opts: { url?: string; applicationName?: string; max?: number } = {}): Pool {
  const pool = new Pool(
    buildPoolConfig(opts.url ?? config.databaseUrl, {
      ssl: config.databaseSsl,
      nodeEnv: config.nodeEnv,
      max: opts.max ?? config.dbPoolMax,
      ...(opts.applicationName ? { applicationName: opts.applicationName } : {}),
    }),
  );
  // An idle client error must not crash the process; the pool discards that client.
  pool.on('error', (err) => logger.error('postgres idle client error', { err: { message: err.message, code: (err as { code?: string }).code } }));
  return pool;
}

/**
 * Run `fn` inside BEGIN/COMMIT on one client. Any thrown error rolls back and is rethrown.
 */
export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // The original error is more useful than a failed rollback; the client is released below.
    }
    throw err;
  } finally {
    client.release();
  }
}
