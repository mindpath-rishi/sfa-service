import { config } from 'dotenv';

/**
 * One time zone for the whole system: UTC. Timestamps are ISO-8601 UTC, and
 * "today", day start/end, daily reports and date filters use UTC days, so
 * nothing depends on where the server, the phone or the portal user is.
 *
 * Importing this module also sets the process clock (TZ=UTC), so plain Date
 * math (setHours(0) …) gives UTC days too. It is imported first in main.ts.
 * APP_TIMEZONE can override it, but leave it unset to stay zone independent.
 */
// This module runs before Nest's ConfigModule loads the env files, so it
// reads them itself (same files, same order). Variables already set in the
// real environment (Docker, pm2) win; nothing else is changed.
if (!process.env.APP_TIMEZONE) {
  const environment = process.env.NODE_ENV?.trim() || 'development';
  const fromFiles = config({
    path: [`.env.${environment}`, '.env'],
    processEnv: {},
    quiet: true,
  }).parsed;
  if (fromFiles?.APP_TIMEZONE)
    process.env.APP_TIMEZONE = fromFiles.APP_TIMEZONE;
}

export const BUSINESS_TIMEZONE = process.env.APP_TIMEZONE || 'UTC';

process.env.TZ = BUSINESS_TIMEZONE;

/** YYYY-MM-DD of `date` in the business time zone. */
export const businessDateKey = (date: Date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);

/** Offset of the business time zone from UTC at `date`, in ms. */
const businessOffsetMs = (date: Date) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: BUSINESS_TIMEZONE,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
};

/**
 * First moment of the business day that contains `date`. The one place that
 * decides where a day starts: use it instead of setHours(0, 0, 0, 0), which
 * depends on the process clock.
 */
export const startOfBusinessDay = (
  date: Date | string | number = new Date(),
) => {
  const midnightUtc = Date.parse(
    `${businessDateKey(new Date(date))}T00:00:00Z`,
  );
  return new Date(midnightUtc - businessOffsetMs(new Date(midnightUtc)));
};

/** Last millisecond of the business day that contains `date`. */
export const endOfBusinessDay = (date: Date | string | number = new Date()) =>
  new Date(
    startOfBusinessDay(
      startOfBusinessDay(date).getTime() + 36 * 60 * 60 * 1000,
    ).getTime() - 1,
  );
