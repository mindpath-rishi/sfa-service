import {
  markAppAlive,
  slotIntervals,
  totalMinutes,
  uncovered,
  workWindows,
  type Interval,
} from './app-alive';

const at = (h: number, m = 0) => Date.UTC(2026, 11, 28, h, m);
const slots = (from: number, to: number) => {
  const result: number[] = [];
  for (let t = from; t < to; t += 5 * 60_000) result.push(t / (5 * 60_000));
  return result;
};
const day: Interval[] = [[at(8), at(17)]];

describe('offline time (app closed / phone off)', () => {
  it('is zero while the phone keeps reporting, also when parked', () => {
    expect(uncovered(day, slotIntervals(slots(at(8), at(17))))).toEqual([]);
  });

  it('counts the time the phone was off', () => {
    const alive = slotIntervals([
      ...slots(at(8), at(10)),
      ...slots(at(12), at(17)),
    ]);
    const gaps = uncovered(day, alive);
    expect(gaps).toEqual([[at(10), at(12)]]);
    expect(totalMinutes(gaps)).toBe(120);
  });

  it('does not count time worked without internet or in Offline Mode', () => {
    const alive = slotIntervals([
      ...slots(at(8), at(10)),
      ...slots(at(12), at(17)),
    ]);
    expect(uncovered(day, [...alive, [at(9, 58), at(12, 1)]])).toEqual([]);
  });

  it('ignores short silences and counts until the end of the window', () => {
    const alive = slotIntervals([
      ...slots(at(8), at(10)),
      ...slots(at(10, 10), at(16)),
    ]);
    expect(uncovered(day, alive)).toEqual([[at(16), at(17)]]);
  });

  it('uses only working time', () => {
    expect(
      workWindows(
        [
          { dayStartTime: new Date(at(8)), dayEndTime: new Date(at(12)) },
          { dayStartTime: new Date(at(13)), status: 'ACTIVE' },
          { dayStartTime: new Date(at(14)), status: 'COMPLETED' },
        ],
        at(15),
      ),
    ).toEqual([
      [at(8), at(12)],
      [at(13), at(15)],
    ]);
  });
});

describe('markAppAlive', () => {
  it('writes a slot once and never throws', async () => {
    const bulkWrite = jest.fn().mockResolvedValue({});
    const now = Date.now();
    await markAppAlive({ bulkWrite }, 'ALIVE-1', [now, now]);
    await markAppAlive({ bulkWrite }, 'ALIVE-1', [now]);
    expect(bulkWrite).toHaveBeenCalledTimes(1);
    expect(bulkWrite.mock.calls[0][0][0].updateOne.update).toEqual({
      $addToSet: { slots: { $each: [Math.floor(now / 300_000)] } },
    });

    // future / broken phone clocks are ignored
    await markAppAlive({ bulkWrite }, 'ALIVE-2', [now + 3_600_000, NaN]);
    expect(bulkWrite).toHaveBeenCalledTimes(1);

    bulkWrite.mockRejectedValue(new Error('E11000'));
    await expect(
      markAppAlive({ bulkWrite }, 'ALIVE-2', [now]),
    ).resolves.toBeUndefined();
  });
});
