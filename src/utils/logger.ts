/**
 * Minimal structured JSON logger (one line per event). Kept dependency-free on purpose.
 *
 * Any field whose key looks like personal data or a secret is replaced with "[redacted]"
 * before it is written, at any depth. Callers should still avoid passing personal data;
 * redaction is the safety net, not the plan.
 */
import type { LogLevel } from '../config/env';

const LEVELS: Record<Exclude<LogLevel, 'silent'>, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY =
  /pass(word)?|secret|token|authori[sz]ation|cookie|api[_-]?key|database_?url|connection_?string|dsn|^email$|^phone|^name$|full_?name|consent_ip|user_?agent|^ip$/i;

/** Strip credentials from any postgres URL that slips into a message. */
const PG_URL = /postgres(?:ql)?:\/\/[^\s'"]+/gi;

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') return value.replace(PG_URL, 'postgres://[redacted]');
  if (value instanceof Error) {
    return { name: value.name, message: redact(value.message, depth + 1), code: (value as { code?: unknown }).code, stack: value.stack ? redact(value.stack, depth + 1) : undefined };
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) ? '[redacted]' : redact(v, depth + 1);
    return out;
  }
  return value;
}

export interface LoggerOptions {
  level: LogLevel;
  base?: LogFields;
  /** Where lines go. Defaults to stdout/stderr. Tests pass a collector. */
  write?: (line: string, level: Exclude<LogLevel, 'silent'>) => void;
}

const defaultWrite = (line: string, level: Exclude<LogLevel, 'silent'>) => {
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
};

export function createLogger(opts: LoggerOptions): Logger {
  const threshold = opts.level === 'silent' ? Infinity : LEVELS[opts.level];
  const write = opts.write ?? defaultWrite;
  const base = opts.base ?? {};

  const log = (level: Exclude<LogLevel, 'silent'>, msg: string, fields?: LogFields) => {
    if (LEVELS[level] < threshold) return;
    const entry = redact({ time: new Date().toISOString(), level, msg, ...base, ...fields }) as LogFields;
    write(JSON.stringify(entry), level);
  };

  return {
    debug: (m, f) => log('debug', m, f),
    info: (m, f) => log('info', m, f),
    warn: (m, f) => log('warn', m, f),
    error: (m, f) => log('error', m, f),
    child: (fields) => createLogger({ ...opts, base: { ...base, ...fields } }),
  };
}

/** A logger that discards everything (tests). */
export const silentLogger: Logger = createLogger({ level: 'silent' });
