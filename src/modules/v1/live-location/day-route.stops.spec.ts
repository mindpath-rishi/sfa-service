import { DayRouteService, settleStops } from './day-route.service';
import { DEFAULT_TRACKING_SETTINGS } from './tracking-settings.service';

/** A stop lasts from arrival until the user leaves, even with few saved points. */
describe('DayRouteService stops', () => {
  const service = new DayRouteService(
    {} as never,
    {} as never,
    {} as never,
    { current: DEFAULT_TRACKING_SETTINGS } as never,
    {} as never,
  ) as unknown as {
    detectStops: (p: unknown[]) => { durationMinutes: number }[];
  };
  const t0 = new Date('2026-11-28T09:00:00Z').getTime();
  const at = (min: number, lat: number) => ({
    latitude: lat,
    longitude: 75.9,
    capturedAt: new Date(t0 + min * 60_000),
    speed: 0,
    accuracy: 10,
  });
  // ~0.009° latitude ≈ 1 km
  const driveIn = [at(0, 22.69), at(1, 22.695)];

  it('counts a 5-minute stop that saved only its arrival point', () => {
    // Arrive at 2 min; standing still saves nothing; leave at 7 min.
    const stops = service.detectStops([
      ...driveIn,
      at(2, 22.7),
      at(7, 22.705),
      at(8, 22.71),
    ]);
    expect(stops).toHaveLength(1);
    expect(stops[0].durationMinutes).toBeCloseTo(5, 5);
  });

  it('ignores a 2-minute pause', () => {
    const stops = service.detectStops([
      ...driveIn,
      at(2, 22.7),
      at(4, 22.705),
      at(5, 22.71),
    ]);
    expect(stops).toHaveLength(0);
  });

  it('does not count hours with tracking off as a stop', () => {
    const stops = service.detectStops([
      ...driveIn,
      at(2, 22.7),
      at(2.5, 22.7),
      at(300, 22.705),
    ]);
    expect(stops).toHaveLength(0);
  });
});

describe('settleStops', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 27, 9, minute));
  const stop = {
    latitude: -15.4,
    longitude: 28.3,
    start: at(10).toISOString(),
    end: at(30).toISOString(),
    durationMinutes: 20,
  };
  const point = (minute: number, latitude: number) => ({
    latitude,
    longitude: 28.3,
    capturedAt: at(minute),
  });

  it('puts wander during the stop on its place and keeps real movement', () => {
    const settled = settleStops(
      [
        point(5, -15.41),
        point(10, -15.4001),
        point(15, -15.4015), // 165 m spike
        point(29, -15.4004),
        point(30, -15.402), // first fix after leaving
      ],
      [stop],
      75,
    );
    expect(settled.map((p) => p.latitude)).toEqual([
      -15.41, -15.4, -15.4, -15.4, -15.402,
    ]);
    expect(settled[2].capturedAt).toEqual(at(15));
  });
});
