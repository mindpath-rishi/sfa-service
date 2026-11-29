/**
 * One time zone for the whole system: UTC. Timestamps are ISO-8601 UTC, and
 * "today", day start/end, daily reports and date filters use UTC days, so
 * nothing depends on where the server, the phone or the portal user is.
 *
 * Importing this module also sets the process clock (TZ=UTC), so plain Date
 * math (setHours(0) …) gives UTC days too. It is imported first in main.ts.
 * APP_TIMEZONE can override it, but leave it unset to stay zone independent.
 */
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
