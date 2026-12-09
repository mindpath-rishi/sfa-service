import { BadRequestException } from '@nestjs/common';

/**
 * Keyset ("cursor") pagination for deep pages on very large collections.
 *
 * `skip(N)` walks N index entries, so page 50,000 is slow. A cursor remembers
 * where the last page ended (the sort value) and the next query starts there:
 *   { createdAt: { $lte: <last value> } } + skip(<rows already returned at that value>)
 * The sort is unchanged, so the same indexes serve it. Only single-key sorts.
 */

interface CursorState {
  /** sort key the cursor was made for */
  k: string;
  /** last value returned */
  v: unknown;
  /** value was a Date */
  d?: 1;
  /** rows already returned with exactly this value */
  n: number;
}

const valueKey = (v: unknown) =>
  v instanceof Date ? `d:${v.getTime()}` : `v:${JSON.stringify(v ?? null)}`;

export function decodeCursor(cursor: string, sortKey: string): CursorState {
  try {
    const state = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as CursorState;
    if (state.k !== sortKey || typeof state.n !== 'number' || state.n < 0) {
      throw new Error('cursor does not match this list');
    }
    if (state.d) state.v = new Date(state.v as string);
    return state;
  } catch {
    throw new BadRequestException('Invalid or expired cursor');
  }
}

/** Single sort key of `sort`, or null when cursors aren't supported for it. */
export function cursorSortKey(
  sort: Record<string, 1 | -1> | undefined,
): { key: string; dir: 1 | -1 } | null {
  const keys = Object.keys(sort ?? {});
  if (keys.length !== 1) return null;
  return { key: keys[0], dir: sort![keys[0]] };
}

/** Filter + skip that resume after `state`. */
export function cursorQuery(
  state: CursorState,
  dir: 1 | -1,
): { filter: Record<string, unknown>; skip: number } {
  return {
    filter: { [state.k]: { [dir < 0 ? '$lte' : '$gte']: state.v } },
    skip: state.n,
  };
}

/** Cursor for the page after `values` (the page's sort values, in order). */
export function nextCursor(
  key: string,
  values: unknown[],
  limit: number,
  previous?: CursorState | null,
): string | null {
  if (values.length < limit || !values.length) return null;
  const last = values[values.length - 1];
  if (last === undefined) return null;
  let ties = 0;
  for (let i = values.length - 1; i >= 0; i--) {
    if (valueKey(values[i]) !== valueKey(last)) break;
    ties++;
  }
  // Whole page shared the cursor's value: keep counting from before.
  if (
    previous &&
    ties === values.length &&
    valueKey(previous.v) === valueKey(last)
  ) {
    ties += previous.n;
  }
  const state: CursorState = {
    k: key,
    v: last,
    n: ties,
    ...(last instanceof Date ? { d: 1 as const } : {}),
  };
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
}
