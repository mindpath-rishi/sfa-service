/**
 * Days are UTC days whatever the machine's zone. Run with different TZ
 * values (e.g. TZ=Asia/Kolkata, TZ=Africa/Lusaka, TZ=America/New_York):
 * the results must not change.
 */
import { BUSINESS_TIMEZONE, businessDateKey } from './timezone';
import {
  dayBounds,
  dayKey,
} from '../../modules/v1/live-location/day-route.service';

describe('business time zone (UTC days)', () => {
  it('uses UTC and sets the process clock to it', () => {
    expect(BUSINESS_TIMEZONE).toBe('UTC');
    expect(process.env.TZ).toBe('UTC');
    expect(new Date('2026-11-28T00:00:00Z').getTimezoneOffset()).toBe(0);
  });

  it.each([
    // [instant, UTC day] — around Indian and Zambian midnights
    ['2026-11-28T18:29:59Z', '2026-11-28'], // 23:59 IST
    ['2026-11-28T18:30:00Z', '2026-11-28'], // 00:00 IST next day → still 28th UTC
    ['2026-11-28T21:59:59Z', '2026-11-28'], // 23:59 Zambia
    ['2026-11-28T22:00:00Z', '2026-11-28'], // 00:00 Zambia next day → still 28th UTC
    ['2026-11-28T23:59:59Z', '2026-11-28'],
    ['2026-11-29T00:00:00Z', '2026-11-29'], // UTC midnight: the day changes here
  ])('%s belongs to %s', (instant, day) => {
    expect(businessDateKey(new Date(instant))).toBe(day);
    expect(dayKey(new Date(instant))).toBe(day);
  });

  it('plain Date math gives UTC midnights', () => {
    const date = new Date('2026-11-28T20:15:00Z');
    date.setHours(0, 0, 0, 0);
    expect(date.toISOString()).toBe('2026-11-28T00:00:00.000Z');
    expect(new Date('2026-11-28T23:30:00Z').getDate()).toBe(28);
  });

  it('a day route covers exactly one UTC day', () => {
    const { from, to } = dayBounds('2026-11-28');
    expect(from.toISOString()).toBe('2026-11-28T00:00:00.000Z');
    expect(to.toISOString()).toBe('2026-11-28T23:59:59.999Z');
  });

  it('month and year edges stay on UTC dates', () => {
    expect(businessDateKey(new Date('2026-12-31T23:59:59Z'))).toBe(
      '2026-12-31',
    );
    expect(businessDateKey(new Date('2027-01-01T00:00:00Z'))).toBe(
      '2027-01-01',
    );
    expect(dayBounds('2027-01-01').from.toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
  });
});
