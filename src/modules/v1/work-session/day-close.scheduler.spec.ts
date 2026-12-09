import { nextRunAt, parseCloseTime } from './day-close.time';

describe('day auto-close schedule', () => {
  it('defaults to 23:45 and reads HH:mm', () => {
    expect(parseCloseTime(undefined)).toEqual([23, 45]);
    expect(parseCloseTime('bad')).toEqual([23, 45]);
    expect(parseCloseTime('25:00')).toEqual([23, 45]);
    expect(parseCloseTime('22:30')).toEqual([22, 30]);
  });

  it('runs today when 23:45 is still ahead, else tomorrow', () => {
    const morning = new Date(2026, 10, 30, 9, 0);
    expect(nextRunAt([23, 45], morning)).toEqual(
      new Date(2026, 10, 30, 23, 45),
    );
    const late = new Date(2026, 10, 30, 23, 50);
    expect(nextRunAt([23, 45], late)).toEqual(new Date(2026, 11, 1, 23, 45));
  });
});
