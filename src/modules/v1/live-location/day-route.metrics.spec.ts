import { DayRouteService } from './day-route.service';

/** Distance and driving time ignore GPS noise, spikes and parked time. */
describe('DayRouteService metrics', () => {
  const service = new DayRouteService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  ) as unknown as {
    travelKm: (p: unknown[]) => number;
    movingMinutes: (p: unknown[]) => number;
  };
  const t0 = new Date('2026-11-28T09:00:00Z').getTime();
  const at = (
    min: number,
    lat: number,
    lng: number,
    speed = 0,
    accuracy = 10,
  ) => ({
    latitude: lat,
    longitude: lng,
    capturedAt: new Date(t0 + min * 60_000),
    speed,
    accuracy,
  });
  // ~0.009° latitude ≈ 1 km
  const drive = Array.from({ length: 11 }, (_, i) =>
    at(i, 22.7 + i * 0.0009, 75.9, 10),
  );

  it('measures a 1 km drive as ~1 km and ~10 minutes', () => {
    expect(service.travelKm(drive)).toBeCloseTo(1, 1);
    expect(service.movingMinutes(drive)).toBeCloseTo(10, 0);
  });

  it('adds nothing for a parked phone wandering inside its accuracy', () => {
    const parked = Array.from({ length: 60 }, (_, i) =>
      at(
        i,
        22.7 + (i % 2 ? 0.0001 : -0.0001),
        75.9 + (i % 3 ? 0.0001 : 0),
        0,
        20,
      ),
    );
    expect(service.travelKm(parked)).toBeLessThan(0.05);
    expect(service.movingMinutes(parked)).toBe(0);
  });

  it('skips a single far GPS spike', () => {
    const withSpike = [
      ...drive.slice(0, 5),
      at(5, 22.75, 75.95, 0, 10),
      ...drive.slice(5),
    ];
    expect(service.travelKm(withSpike)).toBeCloseTo(1, 1);
  });

  it('does not count a long parked gap as driving', () => {
    const gap = [at(0, 22.7, 75.9), at(120, 22.7001, 75.9)];
    expect(service.movingMinutes(gap)).toBe(0);
  });
});
