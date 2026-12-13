import { trimStopsByVisits } from './day-route.service';

const at = (hhmm: string) => `2026-12-13T${hhmm}:00.000Z`;
const shop = { latitude: 25.2, longitude: 55.3 };
const stop = (start: string, end: string, where = shop) => ({
  ...where,
  start: at(start),
  end: at(end),
  durationMinutes: 0,
});

describe('trimStopsByVisits', () => {
  it('keeps the waiting before and after a sale visit as stops', () => {
    const result = trimStopsByVisits(
      [stop('10:00', '10:40')],
      [{ ...shop, start: at('10:10'), end: at('10:20') }],
      5,
    );
    expect(result.map((s) => [s.start, s.end, s.durationMinutes])).toEqual([
      [at('10:00'), at('10:10'), 10],
      [at('10:20'), at('10:40'), 20],
    ]);
  });

  it('hides a stop fully covered by the visit, and parts shorter than the minimum', () => {
    expect(
      trimStopsByVisits(
        [stop('10:00', '10:22')],
        [{ ...shop, start: at('09:58'), end: at('10:19') }],
        5,
      ),
    ).toEqual([]);
  });

  it('keeps a stop at another place during the visit time', () => {
    const far = { latitude: 25.21, longitude: 55.3 }; // ~1.1 km away
    expect(
      trimStopsByVisits(
        [stop('10:00', '10:30', far)],
        [{ ...shop, start: at('10:00'), end: at('10:30') }],
        5,
      ),
    ).toHaveLength(1);
  });

  it('treats a visit still open as covering the rest of the stop', () => {
    const result = trimStopsByVisits(
      [stop('10:00', '10:30')],
      [{ ...shop, start: at('10:12') }],
      5,
    );
    expect(result.map((s) => [s.start, s.end])).toEqual([
      [at('10:00'), at('10:12')],
    ]);
  });
});
