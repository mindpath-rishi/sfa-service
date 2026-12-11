import { DayRouteService } from './day-route.service';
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
