import { BUSINESS_TIMEZONE } from 'src/core/config/timezone';

/**
 * Offline time = working time in which the app was not running (closed, or the
 * phone was off). Working without internet or in Offline Mode is NOT offline:
 * the phone reports those periods, and they count as active.
 */
export type Interval = [start: number, end: number];

const SLOT_MS = 5 * 60_000;
/** Shorter silences are normal (Android delays background work) */
export const OFFLINE_MIN_MS = 15 * 60_000;
const MAX_AGE_MS = 7 * 86_400_000;

const businessDay = (ms: number) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(ms);

type BulkWriter = {
  bulkWrite(operations: any[], options: { ordered: boolean }): Promise<unknown>;
};

/** Slots written last per user: a slot is stored once, not on every point */
const lastSlot = new Map<string, number>();

/** Marks the times the phone was heard from. Best effort: never throws. */
export async function markAppAlive(
  target: BulkWriter,
  userId: string,
  times: number[],
) {
  const now = Date.now();
  const days = new Map<string, Set<number>>();
  for (const time of times) {
    if (!Number.isFinite(time) || time > now + 60_000) continue;
    if (now - time > MAX_AGE_MS) continue;
    const slot = Math.floor(time / SLOT_MS);
    if (lastSlot.get(userId) === slot) continue;
    const day = businessDay(time);
    days.set(day, (days.get(day) ?? new Set()).add(slot));
  }
  if (!days.size) return;
  try {
    await target.bulkWrite(
      [...days].map(([day, slots]) => ({
        updateOne: {
          filter: { userId, day },
          update: { $addToSet: { slots: { $each: [...slots] } } },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    if (lastSlot.size > 5000) lastSlot.clear();
    lastSlot.set(
      userId,
      Math.max(...[...days.values()].flatMap((s) => [...s])),
    );
  } catch {
    // e.g. two first writes of a day racing: the next contact marks the slot
  }
}

export const slotIntervals = (slots: number[] = []): Interval[] =>
  slots.map((slot) => [slot * SLOT_MS, (slot + 1) * SLOT_MS]);

/** Parts of the windows, at least `minMs` long, that no interval covers. */
export function uncovered(
  windows: Interval[],
  intervals: Interval[],
  minMs = OFFLINE_MIN_MS,
): Interval[] {
  const sorted = intervals
    .filter(([start, end]) => end >= start)
    .sort((a, b) => a[0] - b[0]);
  const gaps: Interval[] = [];
  for (const [start, end] of windows) {
    let cursor = start;
    for (const [from, to] of sorted) {
      if (to < cursor) continue;
      if (from >= end) break;
      if (from - cursor >= minMs) gaps.push([cursor, from]);
      cursor = Math.max(cursor, to);
    }
    if (end - cursor >= minMs) gaps.push([cursor, end]);
  }
  return gaps;
}

export const totalMinutes = (intervals: Interval[]) =>
  intervals.reduce((sum, [start, end]) => sum + (end - start), 0) / 60_000;

/** Raw database documents: only the fields below are read */
type Doc = Record<string, any>;

/** Working time of the sessions, up to `limit` (a day left open runs until it). */
export const workWindows = (sessions: Doc[], limit: number): Interval[] =>
  sessions.flatMap((session): Interval[] => {
    const start = new Date(session.dayStartTime ?? NaN).getTime();
    const end = session.dayEndTime
      ? Math.min(new Date(session.dayEndTime).getTime(), limit)
      : String(session.status).toUpperCase() === 'ACTIVE'
        ? limit
        : start;
    return end > start ? [[start, end]] : [];
  });

/** No-internet / Offline Mode periods reported by the phone (app in use) */
export const logIntervals = (logs: Doc[]): Interval[] =>
  logs.map((log) => [
    new Date(log.offlineFrom).getTime(),
    new Date(log.offlineTo).getTime(),
  ]);
