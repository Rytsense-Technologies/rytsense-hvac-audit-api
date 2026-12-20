import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig, loadDbConfig, loadWorkerConfig } from '../../src/config/env';
import { buildPoolConfig } from '../../src/db/pool';

const base = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://user:SuperSecret123@ep-example.us-east-2.aws.neon.tech/rytsense?sslmode=require',
  FRONTEND_ORIGINS: 'http://localhost:3000,https://rytsensetech.com,https://www.rytsensetech.com',
};

const problems = (env: Record<string, string | undefined>): string[] => {
  try {
    loadConfig(env);
    return [];
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
};

describe('loadConfig', () => {
  it('applies defaults (port 4311) and does not require future API keys', () => {
    const c = loadConfig({ ...base, GOOGLE_PLACES_API_KEY: '', PAGESPEED_API_KEY: '', DATAFORSEO_LOGIN: '', DATAFORSEO_PASSWORD: '' });
    expect(c.port).toBe(4311);
    expect(c.frontendOrigins).toEqual(['http://localhost:3000', 'https://rytsensetech.com', 'https://www.rytsensetech.com']);
    expect(c.integrations).toEqual({ googlePlacesApiKey: undefined, pagespeedApiKey: undefined, dataForSeoLogin: undefined, dataForSeoPassword: undefined });
    expect(c.crmProvider).toBeUndefined();
  });

  it('requires DATABASE_URL and FRONTEND_ORIGINS', () => {
    const p = problems({ NODE_ENV: 'development' });
    expect(p.join('\n')).toMatch(/DATABASE_URL is required/);
    expect(p.join('\n')).toMatch(/FRONTEND_ORIGINS is required/);
  });

  it('never echoes the database URL or password in errors', () => {
    const p = problems({ ...base, DATABASE_URL: 'mysql://user:SuperSecret123@host/db' });
    expect(p.join('\n')).toMatch(/DATABASE_URL must be a postgres/);
    expect(p.join('\n')).not.toContain('SuperSecret123');
  });

  it('rejects wildcard or path origins, and http origins in production', () => {
    expect(problems({ ...base, FRONTEND_ORIGINS: '*' }).join()).toMatch(/not a valid origin/);
    expect(problems({ ...base, FRONTEND_ORIGINS: 'https://rytsensetech.com/hvac' }).join()).toMatch(/bare origin/);
    expect(problems({ ...base, NODE_ENV: 'production' }).join()).toMatch(/must use https in production/);
    expect(loadConfig({ ...base, NODE_ENV: 'production', FRONTEND_ORIGINS: 'https://rytsensetech.com,https://www.rytsensetech.com' }).frontendOrigins).toHaveLength(2);
  });

  it('refuses CRM_PROVIDER until a CRM integration exists', () => {
    expect(problems({ ...base, CRM_PROVIDER: 'hubspot' }).join()).toMatch(/no CRM integration is implemented/);
  });

  it('refuses DATABASE_SSL=disable in production and half-configured DataForSEO', () => {
    expect(problems({ ...base, NODE_ENV: 'production', FRONTEND_ORIGINS: 'https://rytsensetech.com', DATABASE_SSL: 'disable' }).join()).toMatch(/not allowed in production/);
    expect(problems({ ...base, DATAFORSEO_LOGIN: 'x' }).join()).toMatch(/must be set together/);
  });

  it('requires a long ADMIN_API_KEY in production and never echoes it', () => {
    const prod = { ...base, NODE_ENV: 'production', FRONTEND_ORIGINS: 'https://rytsensetech.com' };
    const p = problems({ ...prod, ADMIN_API_KEY: 'short-admin-key' });
    expect(p.join()).toMatch(/ADMIN_API_KEY must be at least 32 characters/);
    expect(p.join()).not.toContain('short-admin-key');
    expect(problems({ ...prod, ADMIN_API_KEY: 'a'.repeat(32) })).toEqual([]);
    expect(problems(prod)).toEqual([]);
    expect(problems({ ...base, ADMIN_API_KEY: 'short-admin-key' })).toEqual([]);
  });

  it('caps AI visibility spend by default (200 audits a day, 7-day answer reuse) in the API and the worker', () => {
    expect(loadConfig(base).aiSpend).toEqual({ dailyLimit: 200, reuseDays: 7 });
    expect(loadConfig({ ...base, AI_VISIBILITY_DAILY_LIMIT: '0', AI_VISIBILITY_REUSE_DAYS: '14' }).aiSpend).toEqual({ dailyLimit: 0, reuseDays: 14 });
    expect(loadWorkerConfig({ DATABASE_URL: base.DATABASE_URL, AI_VISIBILITY_DAILY_LIMIT: '50' }).aiSpend).toEqual({ dailyLimit: 50, reuseDays: 7 });
    expect(problems({ ...base, AI_VISIBILITY_REUSE_DAYS: '0' }).join()).toMatch(/AI_VISIBILITY_REUSE_DAYS/);
  });

  it('leaves Turnstile off unless TURNSTILE_SECRET_KEY is set', () => {
    expect(loadConfig(base).turnstileSecretKey).toBeUndefined();
    expect(loadConfig({ ...base, TURNSTILE_SECRET_KEY: '' }).turnstileSecretKey).toBeUndefined();
    expect(loadConfig({ ...base, TURNSTILE_SECRET_KEY: 'test-secret' }).turnstileSecretKey).toBe('test-secret');
  });

  it('database scripts need only the database settings', () => {
    expect(loadDbConfig({ DATABASE_URL: base.DATABASE_URL }).migrationDatabaseUrl).toBe(base.DATABASE_URL);
    expect(loadDbConfig({ DATABASE_URL: base.DATABASE_URL, MIGRATION_DATABASE_URL: 'postgresql://u@direct.neon.tech/db' }).migrationDatabaseUrl).toBe('postgresql://u@direct.neon.tech/db');
  });
});

describe('buildPoolConfig (Neon TLS)', () => {
  it('verifies the certificate when the URL asks for TLS and strips libpq-only params', () => {
    const c = buildPoolConfig(`${base.DATABASE_URL}&channel_binding=require`, { ssl: 'auto', nodeEnv: 'development', max: 5 });
    expect(c.ssl).toEqual({ rejectUnauthorized: true });
    expect(c.connectionString).not.toMatch(/sslmode|channel_binding/);
  });

  it('always uses verified TLS in production; plain TCP only for local URLs without sslmode', () => {
    expect(buildPoolConfig('postgresql://u@db.example/x', { ssl: 'auto', nodeEnv: 'production', max: 5 }).ssl).toEqual({ rejectUnauthorized: true });
    expect(buildPoolConfig('postgresql://postgres@localhost:5432/x', { ssl: 'auto', nodeEnv: 'development', max: 5 }).ssl).toBe(false);
    expect(buildPoolConfig('postgresql://postgres@localhost:5432/x', { ssl: 'require', nodeEnv: 'development', max: 5 }).ssl).toEqual({ rejectUnauthorized: true });
  });
});
