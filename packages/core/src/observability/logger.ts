import type { Writable } from 'node:stream';
import { toUtcIsoTimestamp } from '@yidot/protocol';
import { SENSITIVE_LOG_KEY_REGEX, type LogLevel } from './types.js';

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const MAX_REDACT_DEPTH = 6;

function redactValue(value: unknown, depth: number): unknown {
  if (depth > MAX_REDACT_DEPTH) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = SENSITIVE_LOG_KEY_REGEX.test(key) ? '[REDACTED]' : redactValue(entry, depth + 1);
    }
    return out;
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'symbol') return value.description ?? 'Symbol';
  return '[Function]';
}

export interface StructuredLoggerOptions {
  readonly level?: LogLevel;
  readonly destination?: Writable;
  readonly base?: Readonly<Record<string, unknown>>;
  readonly now?: () => Date;
}

/**
 * Zero-dependency JSON-Lines structured logger.
 * Writes single-line JSON records to an injected Writable stream (or process.stdout),
 * with recursive sensitive-key redaction and child trace/span bindings.
 */
export class StructuredLogger {
  private readonly minLevel: LogLevel;
  private readonly destination: Writable;
  private readonly base: Readonly<Record<string, unknown>>;
  private readonly now: () => Date;

  constructor(options: StructuredLoggerOptions = {}) {
    this.minLevel = options.level ?? 'info';
    this.destination = options.destination ?? process.stdout;
    const redactedBase = redactValue(options.base ?? {}, 0);
    this.base =
      typeof redactedBase === 'object' && redactedBase !== null && !Array.isArray(redactedBase)
        ? Object.freeze({ ...redactedBase })
        : Object.freeze({});
    this.now = options.now ?? (() => new Date());
  }

  child(bindings: Readonly<Record<string, unknown>>): StructuredLogger {
    return new StructuredLogger({
      level: this.minLevel,
      destination: this.destination,
      base: { ...this.base, ...bindings },
      now: this.now,
    });
  }

  debug(msg: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write('debug', msg, fields);
  }

  info(msg: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write('info', msg, fields);
  }

  warn(msg: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write('warn', msg, fields);
  }

  error(msg: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write('error', msg, fields);
  }

  private write(level: LogLevel, msg: string, fields?: Readonly<Record<string, unknown>>): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.minLevel]) return;
    const record: Record<string, unknown> = {
      ...this.base,
      ts: toUtcIsoTimestamp(this.now()),
      level,
      msg,
    };
    if (fields !== undefined) {
      for (const [key, value] of Object.entries(fields)) {
        if (key === 'ts' || key === 'level' || key === 'msg') continue;
        record[key] = SENSITIVE_LOG_KEY_REGEX.test(key) ? '[REDACTED]' : redactValue(value, 0);
      }
    }
    this.destination.write(`${JSON.stringify(record)}\n`);
  }
}
