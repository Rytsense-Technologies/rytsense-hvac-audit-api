/**
 * Environment configuration. Every value the process needs is read and validated here, once,
 * at startup. Validation errors name the variable and the problem, never the value, so a
 * misconfigured DATABASE_URL is never echoed into logs.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import reportRules from '../hvac-audit/config/report_rules.json';

export type NodeEnv = 'development' | 'test' | 'production';
export type DatabaseSslMode = 'auto' | 'require' | 'disable';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid environment configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Load `.env` from the backend folder if it exists. Variables already set in the real
 * environment win (Render sets them in its dashboard and has no .env file).
 */
export function loadDotEnv(file = path.resolve(process.cwd(), '.env')): void {
  if (existsSync(file)) process.loadEnvFile(file);
}

/** Treat `KEY=` (empty) the same as an unset variable. */
const optionalString = z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().trim().optional());

const isPostgresUrl = (v: string) => {
  if (!/^postgres(ql)?:\/\//i.test(v)) return false;
  try {
    const u = new URL(v);
    return u.hostname.length > 0;
  } catch {
    return false;
  }
};

const postgresUrl = (name: string) =>
  z
    .string({ error: `${name} is required` })
    .trim()
    .min(1, `${name} is required`)
    .refine(isPostgresUrl, `${name} must be a postgres:// or postgresql:// connection string`);

const intFromEnv = (def: number, min: number, max: number) =>
  z.preprocess((v) => (v === undefined || v === '' ? def : v), z.coerce.number().int().min(min).max(max));

const dbSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: postgresUrl('DATABASE_URL'),
  /** Optional direct (non-pooled) Neon URL for migrations. Falls back to DATABASE_URL. */
  MIGRATION_DATABASE_URL: optionalString.refine((v) => v === undefined || isPostgresUrl(v), 'MIGRATION_DATABASE_URL must be a postgres:// connection string'),
  DATABASE_SSL: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['auto', 'require', 'disable']).default('auto')),
  DB_POOL_MAX: intFromEnv(5, 1, 50),
  LOG_LEVEL: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info')),
});

const webUrl = (name: string) =>
  optionalString.refine((v) => {
    if (v === undefined) return true;
    try {
      return new URL(v).protocol === 'https:';
    } catch {
      return false;
    }
  }, `${name} must be an https:// URL`);

const brandingShape = {
  /** Growth report branding. All optional: unset contact details are left out of the report. */
  RYTSENSE_BOOKING_URL: webUrl('RYTSENSE_BOOKING_URL'),
  RYTSENSE_WEBSITE_URL: webUrl('RYTSENSE_WEBSITE_URL'),
  RYTSENSE_CONTACT_EMAIL: optionalString.refine((v) => v === undefined || /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v), 'RYTSENSE_CONTACT_EMAIL must be an email address'),
  RYTSENSE_CONTACT_PHONE: optionalString.refine((v) => v === undefined || /^\+?[\d\s().-]{7,25}$/.test(v), 'RYTSENSE_CONTACT_PHONE must be a phone number'),
};

const appSchema = dbSchema.extend({
  PORT: intFromEnv(4311, 1, 65535),
  FRONTEND_ORIGINS: z.string({ error: 'FRONTEND_ORIGINS is required' }).trim().min(1, 'FRONTEND_ORIGINS is required'),
  /** Number of proxy hops to trust for the client IP. Render: 1. Local: 0. */
  TRUST_PROXY: intFromEnv(0, 0, 10),
  RATE_LIMIT_WINDOW_MINUTES: intFromEnv(15, 1, 1440),
  RATE_LIMIT_API_MAX: intFromEnv(100, 1, 100000),
  RATE_LIMIT_SUBMIT_MAX: intFromEnv(5, 1, 10000),
  /** Report polling (GET /api/v1/reports/current) has its own per-IP budget per window. */
  RATE_LIMIT_REPORT_MAX: intFromEnv(300, 1, 100000),
  /** Business search and lookup (POST /api/v1/places/*) per IP per minute. */
  RATE_LIMIT_PLACES_MAX: intFromEnv(30, 1, 100000),
  /** New audit runs (POST /api/v1/audit-runs) per IP per window. */
  RATE_LIMIT_RUN_MAX: intFromEnv(5, 1, 10000),
  DUPLICATE_WINDOW_MINUTES: intFromEnv(10, 0, 1440),
  /** Audit runs: how many of the visitor's keywords get a 49-point Google Maps grid (0 = no grid). */
  GRID_KEYWORDS: intFromEnv(1, 0, 3),
  /** Keyword grids sent to Google per rolling 24 hours, over all visitors (49 paid searches each). */
  GRID_DAILY_SCAN_CAP: intFromEnv(20, 0, 10000),
  CRM_PROVIDER: optionalString,
  /** Shared Google Apps Script web app that writes website leads to the Google Sheet. Optional. */
  LEAD_SHEET_WEBHOOK_URL: optionalString.refine((v) => v === undefined || /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(v), 'LEAD_SHEET_WEBHOOK_URL must be a https://script.google.com/macros/s/<id>/exec URL'),
  /** Days an instant preview report stays readable; its snapshot is purged after that. Max 30. */
  REPORT_TTL_DAYS: intFromEnv(30, 1, 30),
  // Future integrations (Milestone 3+). Accepted and kept out of logs; never required now.
  GOOGLE_PLACES_API_KEY: optionalString,
  /** Optional. Enables the competitor map in the growth report PDF (Maps Static API must be enabled). */
  GOOGLE_STATIC_MAPS_API_KEY: optionalString,
  PAGESPEED_API_KEY: optionalString,
  GOOGLE_PAGESPEED_API_KEY: optionalString,
  DATAFORSEO_LOGIN: optionalString,
  DATAFORSEO_PASSWORD: optionalString,
  OPENAI_API_KEY: optionalString,
  GEMINI_API_KEY: optionalString,
  PERPLEXITY_API_KEY: optionalString,
  ANTHROPIC_API_KEY: optionalString,
  ANTHROPIC_MODEL: optionalString,
  ANTHROPIC_TIMEOUT_MS: intFromEnv(45_000, 1_000, 120_000),
  ANTHROPIC_MAX_TOKENS: intFromEnv(2500, 256, 8192),
  /** Output-token cap on each AI visibility answer (OpenAI, Gemini, Perplexity) to bound cost per audit. */
  AI_VISIBILITY_MAX_TOKENS: intFromEnv(1024, 64, 8192),
  ADMIN_API_KEY: optionalString,
  ...brandingShape,
});

const workerSchema = dbSchema.extend({
  /** Audit runs: how many of the visitor's keywords get a 49-point Google Maps grid (0 = no grid). */
  GRID_KEYWORDS: intFromEnv(1, 0, 3),
  /** Keyword grids sent to Google per rolling 24 hours, over all visitors (49 paid searches each). */
  GRID_DAILY_SCAN_CAP: intFromEnv(20, 0, 10000),
  GOOGLE_PLACES_API_KEY: optionalString,
  GOOGLE_STATIC_MAPS_API_KEY: optionalString,
  PAGESPEED_API_KEY: optionalString,
  GOOGLE_PAGESPEED_API_KEY: optionalString,
  LEAD_SHEET_WEBHOOK_URL: optionalString.refine((v) => v === undefined || /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(v), 'LEAD_SHEET_WEBHOOK_URL must be a https://script.google.com/macros/s/<id>/exec URL'),
  OPENAI_API_KEY: optionalString,
  GEMINI_API_KEY: optionalString,
  PERPLEXITY_API_KEY: optionalString,
  AI_VISIBILITY_MAX_TOKENS: intFromEnv(1024, 64, 8192),
  ...brandingShape,
});

export interface DbConfig {
  nodeEnv: NodeEnv;
  databaseUrl: string;
  migrationDatabaseUrl: string;
  databaseSsl: DatabaseSslMode;
  dbPoolMax: number;
  logLevel: LogLevel;
}

/** Shown in the customer report. Contact details are never invented: unset means not shown. */
export interface BrandingConfig {
  bookingUrl: string;
  websiteUrl: string;
  contactEmail: string | null;
  contactPhone: string | null;
}

/** Google Maps grid limits for audit runs. */
export interface GridConfig {
  keywords: number;
  dailyScanCap: number;
}

export const DEFAULT_GRID: GridConfig = { keywords: 1, dailyScanCap: 20 };

export interface WorkerConfig extends DbConfig {
  grid?: GridConfig;
  branding?: BrandingConfig;
  googlePlacesApiKey: string | undefined;
  staticMapsApiKey?: string | undefined;
  pagespeedApiKey: string | undefined;
  leadSheetWebhookUrl: string | undefined;
  openAiApiKey: string | undefined;
  geminiApiKey: string | undefined;
  perplexityApiKey: string | undefined;
  aiVisibilityMaxTokens?: number;
}

export interface AppConfig extends DbConfig {
  grid?: GridConfig;
  branding?: BrandingConfig;
  port: number;
  frontendOrigins: string[];
  trustProxy: number;
  rateLimit: { windowMinutes: number; apiMax: number; submitMax: number; reportMax?: number; placesMax?: number; runMax?: number };
  duplicateWindowMinutes: number;
  crmProvider: string | undefined;
  leadSheetWebhookUrl: string | undefined;
  reportTtlDays: number;
  adminApiKey: string | undefined;
  aiVisibilityMaxTokens?: number;
  anthropic?: {
    apiKey: string | undefined;
    model: string;
    timeoutMs: number;
    maxTokens: number;
  };
  integrations: {
    googlePlacesApiKey: string | undefined;
    staticMapsApiKey?: string | undefined;
    pagespeedApiKey: string | undefined;
    dataForSeoLogin: string | undefined;
    dataForSeoPassword: string | undefined;
    openAiApiKey: string | undefined;
    geminiApiKey: string | undefined;
    perplexityApiKey: string | undefined;
  };
}

type Env = Record<string, string | undefined>;

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => {
    const key = i.path.join('.') || '(root)';
    // Messages never contain the received value.
    return i.message.startsWith(key) ? i.message : `${key}: ${i.message}`;
  });
}

function toDbConfig(e: z.infer<typeof dbSchema>): DbConfig {
  return {
    nodeEnv: e.NODE_ENV,
    databaseUrl: e.DATABASE_URL,
    migrationDatabaseUrl: e.MIGRATION_DATABASE_URL ?? e.DATABASE_URL,
    databaseSsl: e.DATABASE_SSL,
    dbPoolMax: e.DB_POOL_MAX,
    logLevel: e.LOG_LEVEL,
  };
}

/** The booking page already used by the audit's calls to action (report_rules.json). */
const defaultBookingUrl: string = reportRules.ctas.url;

export function toBranding(e: { RYTSENSE_BOOKING_URL?: string | undefined; RYTSENSE_WEBSITE_URL?: string | undefined; RYTSENSE_CONTACT_EMAIL?: string | undefined; RYTSENSE_CONTACT_PHONE?: string | undefined } = {}): BrandingConfig {
  const bookingUrl = e.RYTSENSE_BOOKING_URL ?? defaultBookingUrl;
  return {
    bookingUrl,
    websiteUrl: e.RYTSENSE_WEBSITE_URL ?? new URL(defaultBookingUrl).origin,
    contactEmail: e.RYTSENSE_CONTACT_EMAIL ?? null,
    contactPhone: e.RYTSENSE_CONTACT_PHONE ?? null,
  };
}

/** Config for database scripts (migrate, seed): only database settings are required. */
export function loadDbConfig(env: Env = process.env): DbConfig {
  const parsed = dbSchema.safeParse(env);
  if (!parsed.success) throw new ConfigError(formatIssues(parsed.error));
  return toDbConfig(parsed.data);
}

/** Config for background worker: database settings plus optional collector API keys. */
export function loadWorkerConfig(env: Env = process.env): WorkerConfig {
  const parsed = workerSchema.safeParse(env);
  if (!parsed.success) throw new ConfigError(formatIssues(parsed.error));
  return {
    ...toDbConfig(parsed.data),
    branding: toBranding(parsed.data),
    grid: { keywords: parsed.data.GRID_KEYWORDS, dailyScanCap: parsed.data.GRID_DAILY_SCAN_CAP },
    googlePlacesApiKey: parsed.data.GOOGLE_PLACES_API_KEY,
    staticMapsApiKey: parsed.data.GOOGLE_STATIC_MAPS_API_KEY,
    pagespeedApiKey: parsed.data.GOOGLE_PAGESPEED_API_KEY ?? parsed.data.PAGESPEED_API_KEY,
    leadSheetWebhookUrl: parsed.data.LEAD_SHEET_WEBHOOK_URL,
    openAiApiKey: parsed.data.OPENAI_API_KEY,
    geminiApiKey: parsed.data.GEMINI_API_KEY,
    perplexityApiKey: parsed.data.PERPLEXITY_API_KEY,
    aiVisibilityMaxTokens: parsed.data.AI_VISIBILITY_MAX_TOKENS,
  };
}

/** Parse FRONTEND_ORIGINS into exact origins. Each entry must be a bare origin, no path. */
export function parseOrigins(raw: string, nodeEnv: NodeEnv): { origins: string[]; problems: string[] } {
  const problems: string[] = [];
  const origins: string[] = [];
  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    let u: URL;
    try {
      u = new URL(entry);
    } catch {
      problems.push(`FRONTEND_ORIGINS: "${entry}" is not a valid origin`);
      continue;
    }
    if (u.origin === 'null' || u.origin !== entry.replace(/\/$/, '')) {
      problems.push(`FRONTEND_ORIGINS: "${entry}" must be a bare origin like https://example.com (no path, query or wildcard)`);
      continue;
    }
    if (nodeEnv === 'production' && u.protocol !== 'https:') {
      problems.push(`FRONTEND_ORIGINS: "${entry}" must use https in production`);
      continue;
    }
    if (!origins.includes(u.origin)) origins.push(u.origin);
  }
  if (!origins.length && !problems.length) problems.push('FRONTEND_ORIGINS must list at least one origin');
  return { origins, problems };
}

/** Full API configuration. Throws ConfigError listing every problem found. */
export function loadConfig(env: Env = process.env): AppConfig {
  const parsed = appSchema.safeParse(env);
  if (!parsed.success) throw new ConfigError(formatIssues(parsed.error));
  const e = parsed.data;
  const problems: string[] = [];

  const { origins, problems: originProblems } = parseOrigins(e.FRONTEND_ORIGINS, e.NODE_ENV);
  problems.push(...originProblems);

  if (e.NODE_ENV === 'production' && e.DATABASE_SSL === 'disable') {
    problems.push('DATABASE_SSL=disable is not allowed in production (Neon requires TLS)');
  }
  if (e.CRM_PROVIDER !== undefined) {
    // No CRM provider has been chosen by marketing yet, so none is implemented. Failing here
    // stops anyone believing leads are being pushed to a CRM when they are not.
    problems.push(`CRM_PROVIDER is set to "${e.CRM_PROVIDER}" but no CRM integration is implemented yet. Leave it empty until marketing supplies the CRM details (see docs/MILESTONE-2-CHECKLIST.md).`);
  }
  if (e.NODE_ENV === 'production' && e.ADMIN_API_KEY !== undefined && e.ADMIN_API_KEY.length < 32) {
    // Unset leaves the admin API disabled; a short key is refused rather than left guessable.
    problems.push('ADMIN_API_KEY must be at least 32 characters in production');
  }
  if ((e.DATAFORSEO_LOGIN === undefined) !== (e.DATAFORSEO_PASSWORD === undefined)) {
    problems.push('DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD must be set together');
  }
  if (problems.length) throw new ConfigError(problems);

  return {
    ...toDbConfig(e),
    branding: toBranding(e),
    port: e.PORT,
    frontendOrigins: origins,
    trustProxy: e.TRUST_PROXY,
    rateLimit: { windowMinutes: e.RATE_LIMIT_WINDOW_MINUTES, apiMax: e.RATE_LIMIT_API_MAX, submitMax: e.RATE_LIMIT_SUBMIT_MAX, reportMax: e.RATE_LIMIT_REPORT_MAX, placesMax: e.RATE_LIMIT_PLACES_MAX, runMax: e.RATE_LIMIT_RUN_MAX },
    grid: { keywords: e.GRID_KEYWORDS, dailyScanCap: e.GRID_DAILY_SCAN_CAP },
    duplicateWindowMinutes: e.DUPLICATE_WINDOW_MINUTES,
    crmProvider: e.CRM_PROVIDER,
    leadSheetWebhookUrl: e.LEAD_SHEET_WEBHOOK_URL,
    reportTtlDays: e.REPORT_TTL_DAYS,
    adminApiKey: e.ADMIN_API_KEY,
    aiVisibilityMaxTokens: e.AI_VISIBILITY_MAX_TOKENS,
    anthropic: {
      apiKey: e.ANTHROPIC_API_KEY,
      model: e.ANTHROPIC_MODEL ?? 'claude-sonnet-4-20250514',
      timeoutMs: e.ANTHROPIC_TIMEOUT_MS,
      maxTokens: e.ANTHROPIC_MAX_TOKENS,
    },
    integrations: {
      googlePlacesApiKey: e.GOOGLE_PLACES_API_KEY,
      staticMapsApiKey: e.GOOGLE_STATIC_MAPS_API_KEY,
      pagespeedApiKey: e.GOOGLE_PAGESPEED_API_KEY ?? e.PAGESPEED_API_KEY,
      dataForSeoLogin: e.DATAFORSEO_LOGIN,
      dataForSeoPassword: e.DATAFORSEO_PASSWORD,
      openAiApiKey: e.OPENAI_API_KEY,
      geminiApiKey: e.GEMINI_API_KEY,
      perplexityApiKey: e.PERPLEXITY_API_KEY,
    },
  };
}
