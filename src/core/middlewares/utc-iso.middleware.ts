import type { NextFunction, Request, Response } from 'express';

/**
 * Every time the API stores is UTC ISO-8601 ("2026-11-28T18:30:00.000Z").
 * Clients may send a local offset ("2026-11-29T00:00:00+05:30") or no zone at
 * all; this converts such date-time strings in the JSON body and query to UTC
 * ISO before validation, so nested objects saved as-is (locations, logs …)
 * are UTC too. Plain dates ("2026-11-28") are UTC days and are left alone.
 */
const DATE_TIME =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const MAX_DEPTH = 12;

export const toUtcIso = (value: string): string => {
  if (!DATE_TIME.test(value)) return value;
  if (value.endsWith('Z') && value.length === 24) return value; // already UTC ISO
  const hasZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(value.slice(10));
  const date = new Date(
    hasZone ? value.replace(' ', 'T') : `${value.replace(' ', 'T')}Z`,
  );
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
};

export const normalizeUtc = (input: unknown, depth = 0): unknown => {
  if (depth > MAX_DEPTH || input == null) return input;
  if (typeof input === 'string') return toUtcIso(input);
  if (Array.isArray(input))
    return input.map((item) => normalizeUtc(item, depth + 1));
  if (
    typeof input === 'object' &&
    Object.getPrototypeOf(input) === Object.prototype
  ) {
    const record = input as Record<string, unknown>;
    for (const key of Object.keys(record))
      record[key] = normalizeUtc(record[key], depth + 1);
  }
  return input;
};

export function utcIsoMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  if (req.body && typeof req.body === 'object') normalizeUtc(req.body);
  // Express 5: req.query is a getter that re-parses on every read, so the
  // normalised copy replaces it (own property) instead of being mutated.
  const query = req.query as Record<string, unknown> | undefined;
  if (query && typeof query === 'object') {
    const normalized = normalizeUtc({ ...query });
    Object.defineProperty(req, 'query', {
      value: normalized,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  next();
}
