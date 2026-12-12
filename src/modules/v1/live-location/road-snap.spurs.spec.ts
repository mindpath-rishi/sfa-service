import { removeSpurs } from './road-snap.service';

type LatLng = [number, number];

// ~11 m per 0.0001° latitude
const north = (meters: number): LatLng => [22.7 + meters / 111_000, 75.85];

describe('removeSpurs', () => {
  it('drops a U-turn spur the GPS trace never reached', () => {
    // GPS fixes went straight on from 100 m, never jumped to the 200 m spur
    const matchedWithSpur: LatLng[] = [
      north(0),
      north(100),
      [22.7 + 100 / 111_000, 75.85 + 150 / 103_000], // east spur, 150 m
      north(100),
      north(200),
      north(300),
    ];
    const trace: LatLng[] = [north(0), north(100), north(200), north(300)];

    expect(removeSpurs(matchedWithSpur, trace)).toEqual([
      north(0),
      north(100),
      north(200),
      north(300),
    ]);
    // A straight line is untouched
    expect(removeSpurs(trace, trace)).toEqual(trace);
  });

  it('keeps an out-and-back the van really drove', () => {
    const shop: LatLng = [22.7 + 100 / 111_000, 75.85 + 150 / 103_000];
    const matched: LatLng[] = [
      north(0),
      north(100),
      shop,
      north(100),
      north(200),
    ];
    const trace: LatLng[] = [
      north(0),
      north(100),
      shop,
      north(100),
      north(200),
    ];

    expect(removeSpurs(matched, trace)).toEqual(matched);
  });
});
