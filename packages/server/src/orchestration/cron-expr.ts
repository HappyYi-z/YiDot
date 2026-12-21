import { YiDotError } from '@yidot/protocol';

export interface ParsedCronExpression {
  readonly minute: readonly number[];
  readonly hour: readonly number[];
  readonly dayOfMonth: readonly number[];
  readonly month: readonly number[];
  readonly dayOfWeek: readonly number[];
  readonly dayOfMonthWildcard: boolean;
  readonly dayOfWeekWildcard: boolean;
}

const MAX_SEARCH_YEARS = 4;

function parseBoundedInt(token: string, min: number, max: number, label: string): number {
  if (!/^\d+$/.test(token)) {
    throw new YiDotError('VALIDATION_FAILED', `Invalid cron ${label} value '${token}'`, 400);
  }
  const value = Number.parseInt(token, 10);
  if (value < min || value > max) {
    throw new YiDotError(
      'VALIDATION_FAILED',
      `Cron ${label} value ${value} out of range [${min}, ${max}]`,
      400,
    );
  }
  return value;
}

function parseField(raw: string, min: number, max: number, label: string): {
  readonly values: readonly number[];
  readonly isWildcard: boolean;
} {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new YiDotError('VALIDATION_FAILED', `Empty cron ${label} field`, 400);
  }
  const selected = new Set<number>();
  const parts = trimmed.split(',');
  for (const part of parts) {
    const slashSplit = part.split('/');
    if (slashSplit.length > 2) {
      throw new YiDotError('VALIDATION_FAILED', `Invalid cron step '${part}' in ${label}`, 400);
    }
    const rangePart = slashSplit[0] ?? '';
    const stepPart = slashSplit[1];
    const step =
      stepPart !== undefined ? parseBoundedInt(stepPart, 1, max - min + 1, `${label} step`) : 1;

    let start = min;
    let end = max;
    if (rangePart !== '*') {
      const dashSplit = rangePart.split('-');
      if (dashSplit.length === 1) {
        const single = parseBoundedInt(dashSplit[0] ?? '', min, max, label);
        start = single;
        end = stepPart !== undefined ? max : single;
      } else if (dashSplit.length === 2) {
        start = parseBoundedInt(dashSplit[0] ?? '', min, max, label);
        end = parseBoundedInt(dashSplit[1] ?? '', min, max, label);
        if (end < start) {
          throw new YiDotError(
            'VALIDATION_FAILED',
            `Cron ${label} range end ${end} precedes start ${start}`,
            400,
          );
        }
      } else {
        throw new YiDotError('VALIDATION_FAILED', `Invalid cron range '${rangePart}'`, 400);
      }
    }

    for (let v = start; v <= end; v += step) {
      selected.add(v);
    }
  }
  if (selected.size === 0) {
    throw new YiDotError('VALIDATION_FAILED', `Cron ${label} field matched no values`, 400);
  }
  return {
    values: [...selected].sort((a, b) => a - b),
    isWildcard: trimmed === '*',
  };
}

/** Parses a standard 5-field UTC cron expression: minute hour dayOfMonth month dayOfWeek. */
export function parseCronExpression(spec: string): ParsedCronExpression {
  const fields = spec.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new YiDotError(
      'VALIDATION_FAILED',
      `Cron expression must have exactly 5 fields, got ${fields.length}`,
      400,
    );
  }
  const minute = parseField(fields[0] ?? '', 0, 59, 'minute');
  const hour = parseField(fields[1] ?? '', 0, 23, 'hour');
  const dom = parseField(fields[2] ?? '', 1, 31, 'dayOfMonth');
  const month = parseField(fields[3] ?? '', 1, 12, 'month');
  const dow = parseField(fields[4] ?? '', 0, 6, 'dayOfWeek');
  return Object.freeze({
    minute: minute.values,
    hour: hour.values,
    dayOfMonth: dom.values,
    month: month.values,
    dayOfWeek: dow.values,
    dayOfMonthWildcard: dom.isWildcard,
    dayOfWeekWildcard: dow.isWildcard,
  });
}

function matchesDay(expr: ParsedCronExpression, dom: number, dow: number): boolean {
  const domMatch = expr.dayOfMonth.includes(dom);
  const dowMatch = expr.dayOfWeek.includes(dow);
  if (expr.dayOfMonthWildcard) return dowMatch;
  if (expr.dayOfWeekWildcard) return domMatch;
  return domMatch || dowMatch;
}

/** Computes the earliest UTC timestamp strictly after `afterDate` matching the 5-field cron spec. */
export function computeNextCronRun(spec: string, afterDate: Date): Date {
  const expr = parseCronExpression(spec);
  const candidate = new Date(afterDate.getTime());
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
  const limitYear = candidate.getUTCFullYear() + MAX_SEARCH_YEARS;

  while (candidate.getUTCFullYear() <= limitYear) {
    const m = candidate.getUTCMonth() + 1;
    if (!expr.month.includes(m)) {
      candidate.setUTCMonth(candidate.getUTCMonth() + 1, 1);
      candidate.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!matchesDay(expr, candidate.getUTCDate(), candidate.getUTCDay())) {
      candidate.setUTCDate(candidate.getUTCDate() + 1);
      candidate.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!expr.hour.includes(candidate.getUTCHours())) {
      candidate.setUTCHours(candidate.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!expr.minute.includes(candidate.getUTCMinutes())) {
      candidate.setUTCMinutes(candidate.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return new Date(candidate.getTime());
  }

  throw new YiDotError(
    'VALIDATION_FAILED',
    `Cron expression '${spec}' has no occurrence within ${MAX_SEARCH_YEARS} years`,
    400,
  );
}
