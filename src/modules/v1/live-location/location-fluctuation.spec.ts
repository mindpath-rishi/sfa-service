import {
  classifyFix,
  isSpike,
  refineHeldPosition,
  removeFluctuations,
  type Fix,
  removeExcursions,
  removeHops,
  cleanTrail,
  fixDistance,
} from './location-fluctuation';

const BASE = { lat: -12.8, lng: 28.2 };
/** Point `north` metres north of BASE, `sec` seconds in. */
const at = (north: number, sec: number, extra: Partial<Fix> = {}): Fix => ({
  lat: BASE.lat + north / 111_320,
  lng: BASE.lng,
  t: sec * 1000,
  acc: 10,
  ...extra,
});

describe('classifyFix', () => {
  it('drops impossible jumps', () => {
    expect(classifyFix(at(0, 0), at(2000, 10))).toEqual({
      action: 'drop',
      reason: 'IMPOSSIBLE_SPEED',
    });
  });

  it('drops a coarse network fix that contradicts a good GPS fix', () => {
    expect(
      classifyFix(at(0, 0, { acc: 8 }), at(120, 30, { acc: 100 })),
    ).toEqual({
      action: 'drop',
      reason: 'COARSE_JUMP',
    });
  });

  it('holds drift and jitter while standing still', () => {
    expect(
      classifyFix(at(0, 0, { acc: 30 }), at(20, 30, { acc: 30 })).action,
    ).toBe('hold');
    expect(classifyFix(at(0, 0), at(15, 60)).action).toBe('hold');
  });

  it('marks a far jump without reported speed as a suspect', () => {
    expect(classifyFix(at(0, 0), at(150, 30)).action).toBe('suspect');
  });

  it('trusts movement when the device reports speed', () => {
    expect(classifyFix(at(0, 0), at(150, 30, { spd: 5 })).action).toBe(
      'accept',
    );
  });

  it('accepts a clearly more accurate fix', () => {
    expect(
      classifyFix(at(0, 0, { acc: 80 }), at(60, 30, { acc: 8 })).action,
    ).toBe('accept');
  });
});

describe('isSpike', () => {
  it('is a spike when the next fix returns home', () => {
    expect(isSpike(at(0, 0), at(150, 30), at(5, 60))).toBe(true);
  });

  it('is a real move when the next fix stays near the suspect', () => {
    expect(isSpike(at(0, 0), at(150, 30), at(160, 60))).toBe(false);
  });
});

describe('removeFluctuations', () => {
  it('removes a spike and holds jitter, keeping a real move', () => {
    const out = removeFluctuations([
      at(0, 0),
      at(8, 30), // jitter → held
      at(180, 60), // spike
      at(3, 90), // back home
      at(400, 300, { spd: 3 }), // real move
    ]);
    expect(out).toHaveLength(4);
    expect(out[1].lat).toBe(out[0].lat);
    expect(out.some((p) => p.t === 60_000)).toBe(false);
    expect(out[out.length - 1].t).toBe(300_000);
  });
});

describe('stale out-and-back fix', () => {
  it('drops one far fix between two identical positions, even minutes apart', () => {
    const shop = { lat: 22.77134, lng: 75.89814, acc: 10 };
    const fixes = [
      { ...shop, t: 1797002521846 },
      { lat: 22.76542, lng: 75.89691, acc: 10, t: 1797004102362 }, // 660 m away
      { ...shop, t: 1797004365978 }, // 4.4 min later, same spot
    ];
    expect(removeFluctuations(fixes).map((fix) => fix.lat)).toEqual([
      22.77134, 22.77134,
    ]);
  });
});

describe('held position refinement (arrive on the road, walk indoors)', () => {
  const road = { lat: -15.4, lng: 28.3 };
  // ~10 m north of the road fix
  const home = { lat: road.lat + 0.00009, lng: road.lng };

  it('needs a few held fixes before moving the place', () => {
    expect(
      refineHeldPosition([
        { ...home, acc: 15 },
        { ...home, acc: 15 },
      ]),
    ).toBeNull();
  });

  it('settles on the indoor place instead of the arrival fix', () => {
    const t0 = Date.UTC(2026, 11, 12, 10);
    const fixes = [
      { ...road, acc: 5, spd: 0, t: t0 },
      ...Array.from({ length: 8 }, (_, i) => ({
        lat: home.lat + (i % 2 ? 0.00001 : -0.00001),
        lng: home.lng,
        acc: 15,
        spd: 0,
        t: t0 + (i + 1) * 30_000,
      })),
    ];
    const out = removeFluctuations(fixes);
    const last = out[out.length - 1];
    const metersFromHome = Math.abs(last.lat - home.lat) * 111_320;
    expect(metersFromHome).toBeLessThan(2);
  });
});

describe('removeExcursions (parked salesman, alternating bad fixes)', () => {
  // Real trail of a phone that never moved (12 Dec): every few fixes jump
  // ~30–170 m west and come straight back.
  const home = { lat: 22.77137, lng: 75.8982 };
  const far = { lat: 22.77121, lng: 75.89652 }; // ~170 m west
  const near = { lat: 22.77129, lng: 75.89766 }; // ~55 m west
  const at = (p: { lat: number; lng: number }, s: number) => ({
    ...p,
    t: s * 1000,
    acc: 10,
  });

  it('drops out-and-back excursions so the parked spot travels 0 km', () => {
    const fixes = [
      at(home, 0),
      at(far, 11),
      at(home, 23),
      at(near, 34),
      at(home, 45),
      at(far, 70),
      at(home, 82),
      at(home, 140),
    ];
    const kept = removeExcursions(fixes);
    expect(kept.every((f) => fixDistance(f, { ...home, t: 0 }) <= 25)).toBe(
      true,
    );
  });

  it('keeps a real move that does not come back', () => {
    const shop = { lat: 22.7725, lng: 75.8995 }; // ~190 m away
    const fixes = [
      at(home, 0),
      at(near, 30),
      at(shop, 60),
      at(shop, 120),
      at(shop, 200),
    ];
    expect(removeExcursions(fixes)).toHaveLength(5);
  });

  it('keeps a trip out and back when the phone reports driving speed', () => {
    const driving = (p: { lat: number; lng: number }, s: number) => ({
      ...at(p, s),
      spd: 8,
    });
    const fixes = [
      at(home, 0),
      driving(far, 30),
      driving(far, 45),
      at(home, 90),
    ];
    expect(removeExcursions(fixes)).toHaveLength(4);
  });
});

describe('removeHops (several bad fixes in a row at a wrong place)', () => {
  const LAT = -15.4;
  // metres north of the parked place
  const at = (meters: number, minute: number, spd: number | null = 0): Fix => ({
    lat: LAT + meters / 111_320,
    lng: 28.3,
    t: Date.UTC(2026, 11, 27, 9) + minute * 60_000,
    acc: 12,
    spd,
  });
  const farthest = (fixes: Fix[]) =>
    Math.max(...fixes.map((fix) => fixDistance(at(0, 0), fix)));

  it('drops a 5-minute jump to a wrong place and back', () => {
    const trail = [
      at(0, 0),
      at(3, 20),
      at(220, 21),
      at(225, 23),
      at(218, 26),
      at(4, 27),
      at(0, 40),
    ];
    expect(farthest(cleanTrail(trail))).toBeLessThan(25);
  });

  it('keeps a walk to a shop and back (fixes on the way)', () => {
    const trail = [0, 40, 90, 150, 200, 200, 150, 90, 40, 0].map((m, i) =>
      at(m, i, 1.1),
    );
    expect(farthest(removeHops(trail))).toBeCloseTo(200, 0);
  });

  it('keeps a walk that starts from a parked place', () => {
    const trail = [0, 0, 60, 120, 180, 120, 60, 0].map((m, i) => at(m, i, 1.1));
    expect(farthest(removeHops(trail))).toBeCloseTo(180, 0);
  });

  it('does not mix fixes held at the old place into the new place', () => {
    const trail = [
      ...[0, 2, 3, 1].map((m, i) => at(m, i)),
      ...[400, 402, 401, 403].map((m, i) => at(m, 10 + i)),
    ];
    const distances = removeFluctuations(trail)
      .slice(4)
      .map((fix) => fixDistance(at(0, 0), fix));
    expect(Math.min(...distances)).toBeGreaterThan(390);
  });

  it('keeps a trip when the phone reports speed', () => {
    const trail = [at(0, 0), at(300, 1, 8), at(320, 4), at(0, 6, 8)];
    expect(removeHops(trail)).toHaveLength(4);
  });

  it('keeps a move to a new place that does not come back', () => {
    const trail = [at(0, 0), at(300, 5), at(302, 7), at(301, 30)];
    expect(removeHops(trail)).toHaveLength(4);
  });
});
