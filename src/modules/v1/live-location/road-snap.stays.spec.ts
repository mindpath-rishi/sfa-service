import { isDetour, RoadSnapService } from './road-snap.service';

/**
 * OSRM fake: "matches" every coordinate onto a road ~100 m north of it,
 * which is what used to move a user standing inside a building onto the road.
 */
const ROAD_OFFSET_LAT = 0.0009; // ~100 m

let matchConfidence = 0.9;

describe('RoadSnapService – stays keep their real position', () => {
  const originalFetch = global.fetch;
  const originalUrl = process.env.OSRM_URL;
  let service: RoadSnapService;
  let calls: string[];

  beforeEach(() => {
    process.env.OSRM_URL = 'http://osrm.test';
    calls = [];
    matchConfidence = 0.9;
    global.fetch = jest.fn((url: string) => {
      calls.push(url);
      const coords = url
        .split('/driving/')[1]
        .split('?')[0]
        .split(';')
        .map((pair) => pair.split(',').map(Number));
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            code: 'Ok',
            matchings: [
              {
                confidence: matchConfidence,
                geometry: {
                  coordinates: coords.map(([lng, lat]) => [
                    lng,
                    lat + ROAD_OFFSET_LAT,
                  ]),
                },
              },
            ],
          }),
      });
    }) as unknown as typeof fetch;

    const cache = {
      findOne: jest.fn().mockResolvedValue(null),
      updateOne: jest.fn().mockResolvedValue({}),
      createIndex: jest.fn().mockResolvedValue('ok'),
    };
    const mongo = { getDb: () => ({ collection: () => cache }) };
    const settings = { current: { roadSnapEnabled: true } };
    service = new RoadSnapService(mongo as never, settings as never);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.OSRM_URL = originalUrl;
  });

  const at = (min: number) => new Date(Date.UTC(2026, 10, 28, 8, min));

  it('draws a 10-minute stay exactly where the user was, not on the road', async () => {
    const shop = { latitude: 12.0, longitude: 77.0 };
    const points = [
      { latitude: 11.99, longitude: 77.0, capturedAt: at(0) }, // ~1.1 km south, driving
      { latitude: 11.995, longitude: 77.0, capturedAt: at(2) },
      { ...shop, capturedAt: at(4) },
      { latitude: 12.00005, longitude: 77.0, capturedAt: at(9) }, // drift inside the shop
      { ...shop, capturedAt: at(14) },
    ];

    const { path, snapped } = await service.snap('s1', points, true);

    expect(snapped).toBe(true);
    // The stay point is in the path at its real (unsnapped) position, and it is the end
    expect(path[path.length - 1]).toEqual([12.0, 77.0]);
    // Only the drive was sent to OSRM; the stay was not road-matched on its own
    expect(calls).toHaveLength(1);
  });

  it('still road-matches a drive with no stay', async () => {
    const points = [
      { latitude: 11.99, longitude: 77.0, capturedAt: at(0) },
      { latitude: 11.995, longitude: 77.0, capturedAt: at(1) },
      { latitude: 12.0, longitude: 77.0, capturedAt: at(2) },
    ];
    const { path } = await service.snap('s2', points, true);
    expect(path[path.length - 1][0]).toBeCloseTo(12.0 + ROAD_OFFSET_LAT, 5);
  });

  it('keeps the GPS trace when OSRM is unsure of the road (no invented path)', async () => {
    matchConfidence = 0.2;
    const points = [
      { latitude: 11.99, longitude: 77.0, capturedAt: at(0) },
      { latitude: 11.995, longitude: 77.0, capturedAt: at(1) },
      { latitude: 12.0, longitude: 77.0, capturedAt: at(2) },
    ];
    const { path } = await service.snap('s3', points, true);
    expect(path[path.length - 1]).toEqual([12.0, 77.0]);
  });

  it('never road-matches across a long time gap (route unknown)', async () => {
    const points = [
      { latitude: 11.99, longitude: 77.0, capturedAt: at(0) },
      { latitude: 11.995, longitude: 77.0, capturedAt: at(20) },
    ];
    await service.snap('s4', points, true);
    expect(calls).toHaveLength(0);
  });

  it('flags a matched line much longer than the trace as a detour', () => {
    const trace: [number, number][] = [
      [12.0, 77.0],
      [12.001, 77.0],
    ];
    const loop: [number, number][] = [
      [12.0, 77.0],
      [12.0, 77.004],
      [12.001, 77.004],
      [12.001, 77.0],
    ];
    expect(isDetour(loop, trace)).toBe(true);
    expect(isDetour(trace, trace)).toBe(false);
  });
});
