import {
  haversineMeters,
  simplifyTrail,
  stationarySince,
} from './path-compact';

const at = (minute: number) =>
  new Date(Date.UTC(2026, 0, 1, 9, minute)).toISOString();

describe('haversineMeters', () => {
  it('measures ~111 m per 0.001° of latitude', () => {
    const distance = haversineMeters(
      { latitude: 10, longitude: 20 },
      { latitude: 10.001, longitude: 20 },
    );
    expect(distance).toBeGreaterThan(110);
    expect(distance).toBeLessThan(112);
  });
});

describe('simplifyTrail', () => {
  it('drops points on a straight line and keeps the ends', () => {
    const line = Array.from({ length: 50 }, (_, i) => ({
      latitude: 10 + i * 0.0001,
      longitude: 20,
    }));
    const result = simplifyTrail(line, 5);
    expect(result).toEqual([line[0], line[49]]);
  });

  it('keeps a corner', () => {
    const corner = [
      { latitude: 10, longitude: 20 },
      { latitude: 10.001, longitude: 20 },
      { latitude: 10.002, longitude: 20 },
      { latitude: 10.002, longitude: 20.001 },
      { latitude: 10.002, longitude: 20.002 },
    ];
    expect(simplifyTrail(corner, 5)).toEqual([corner[0], corner[2], corner[4]]);
  });

  it('returns short trails unchanged', () => {
    const two = [
      { latitude: 1, longitude: 1 },
      { latitude: 2, longitude: 2 },
    ];
    expect(simplifyTrail(two)).toEqual(two);
    expect(simplifyTrail([])).toEqual([]);
  });
});

describe('stationarySince', () => {
  it('returns the start of the trailing stay', () => {
    const points = [
      { latitude: 10, longitude: 20, capturedAt: at(0) },
      { latitude: 10.01, longitude: 20, capturedAt: at(5) }, // ~1.1 km away
      { latitude: 10.01, longitude: 20.0001, capturedAt: at(10) },
      { latitude: 10.0101, longitude: 20, capturedAt: at(20) },
    ];
    expect(stationarySince(points)).toBe(at(5));
  });

  it('is null while moving', () => {
    const points = [
      { latitude: 10, longitude: 20, capturedAt: at(0) },
      { latitude: 10.01, longitude: 20, capturedAt: at(5) },
    ];
    expect(stationarySince(points)).toBeNull();
  });
});
