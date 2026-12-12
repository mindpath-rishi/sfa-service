import {
  classifyFix,
  isSpike,
  removeFluctuations,
  type Fix,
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
