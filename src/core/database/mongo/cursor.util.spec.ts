import { BadRequestException } from '@nestjs/common';
import {
  cursorQuery,
  cursorSortKey,
  decodeCursor,
  nextCursor,
} from './cursor.util';

/** Simulates paging a sorted (desc) list exactly as the repository does. */
function pageAll(values: Date[], limit: number): Date[][] {
  const sorted = [...values].sort((a, b) => b.getTime() - a.getTime());
  const pages: Date[][] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard++) {
    let rows = sorted;
    let skip = 0;
    let state: ReturnType<typeof decodeCursor> | null = null;
    if (cursor) {
      state = decodeCursor(cursor, 'createdAt');
      const q = cursorQuery(state, -1);
      const lte = (q.filter.createdAt as any).$lte as Date;
      rows = sorted.filter((d) => d.getTime() <= lte.getTime());
      skip = q.skip;
    }
    const page = rows.slice(skip, skip + limit);
    if (page.length) pages.push(page);
    cursor = nextCursor('createdAt', page, limit, state);
    if (!cursor) break;
  }
  return pages;
}

describe('cursor pagination', () => {
  const d = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));

  it('walks every row exactly once, including long runs of equal values', () => {
    // 3 unique, then 7 rows sharing one timestamp (bulk insert), then 2 more
    const values = [d(9), d(8), d(7), ...Array(7).fill(d(5)), d(2), d(1)];
    for (const limit of [1, 2, 3, 4, 5, 20]) {
      const pages = pageAll(values, limit);
      expect(pages.flat().map((x) => x.getTime())).toEqual(
        [...values]
          .sort((a, b) => b.getTime() - a.getTime())
          .map((x) => x.getTime()),
      );
    }
  });

  it('returns no cursor on a short (last) page', () => {
    expect(nextCursor('createdAt', [d(1)], 10)).toBeNull();
    expect(nextCursor('createdAt', [], 10)).toBeNull();
  });

  it('round-trips dates and the direction filter', () => {
    const c = nextCursor('createdAt', [d(3), d(2)], 2)!;
    const state = decodeCursor(c, 'createdAt');
    expect(state.v).toEqual(d(2));
    expect(cursorQuery(state, 1).filter).toEqual({ createdAt: { $gte: d(2) } });
  });

  it('rejects tampered or mismatched cursors', () => {
    expect(() => decodeCursor('not-a-cursor', 'createdAt')).toThrow(
      BadRequestException,
    );
    const c = nextCursor('createdAt', [d(1)], 1)!;
    expect(() => decodeCursor(c, 'name')).toThrow(BadRequestException);
  });

  it('only supports single-key sorts', () => {
    expect(cursorSortKey({ createdAt: -1 })).toEqual({
      key: 'createdAt',
      dir: -1,
    });
    expect(cursorSortKey({ status: 1, createdAt: -1 })).toBeNull();
    expect(cursorSortKey(undefined)).toBeNull();
  });
});
