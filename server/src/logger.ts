/**
 * Structured JSON logger (contracts §9).
 *
 * - One JSON object per line on the configured stream.
 * - Levels: debug < info < warn < error; the configured level is the minimum
 *   emitted.
 * - Redaction: any field whose key looks like a secret, token, cookie,
 *   password, authorization value, credential, or API key is replaced with
 *   "[REDACTED]" at any depth, so logs never contain credentials at the
 *   default level. Message content is never logged by the application.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_VALUE: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export const REDACTED = '[REDACTED]';

/** Keys matching this pattern are always redacted, case-insensitive. */
const SENSITIVE_KEY_PATTERN =
  /(secret|token|password|passwd|cookie|authorization|credential|api[-_]?key)/i;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

/** Deep-redacts sensitive keys in arbitrary log data. Primitives pass through. */
export function redactValue(value: unknown, key?: string): unknown {
  if (key !== undefined && isSensitiveKey(key)) {
    return REDACTED;
  }
  if (value instanceof Error) {
    return redactValue({ name: value.name, message: value.message, stack: value.stack });
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      out[childKey] = redactValue(childValue, childKey);
    }
    return out;
  }
  return value;
}

/** Redacts sensitive HTTP headers (authorization, cookie, set-cookie, API keys, ...). */
export function redactHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = isSensitiveKey(key) ? REDACTED : value;
  }
  return out;
}

export interface LogFields {
  [key: string]: unknown;
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export interface LoggerOptions {
  level: LogLevel;
  stream?: { write(chunk: string): unknown };
  now?: () => Date;
}

export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVEL_VALUE[options.level];
  const stream = options.stream ?? process.stdout;
  const now = options.now ?? (() => new Date());

  const log = (level: LogLevel, msg: string, fields: LogFields = {}): void => {
    if (LEVEL_VALUE[level] < threshold) {
      return;
    }
    // Core fields come last so log data can never override level/time/msg.
    const entry = {
      ...(redactValue(fields) as LogFields),
      level,
      time: now().toISOString(),
      msg,
    };
    stream.write(`${JSON.stringify(entry)}\n`);
  };

  return {
    debug: (msg, fields) => log('debug', msg, fields),
    info: (msg, fields) => log('info', msg, fields),
    warn: (msg, fields) => log('warn', msg, fields),
    error: (msg, fields) => log('error', msg, fields),
  };
}

/** Logger that discards everything; used in tests that do not assert on logs. */
export function createNullLogger(): Logger {
  return createLogger({ level: 'error', stream: { write: () => undefined } });
}
