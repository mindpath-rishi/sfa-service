import { ClientSession, QueryOptions } from 'mongoose';

export interface PaginationOptions {
  page?: number;
  limit?: number;
  sort?: Record<string, 1 | -1>;
  /** `meta.nextCursor` of the previous page (keyset pagination; ignores page) */
  cursor?: string;
}

export interface RepoOptions extends QueryOptions {
  session?: ClientSession;
  includeDeleted?: boolean;
}

export interface PaginatedResult<T> {
  items: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    /** true when `total` hit the count cap (real total is larger) */
    totalIsCapped?: boolean;
    /** pass as `cursor` to get the next page; null on the last page */
    nextCursor?: string | null;
  };
}
