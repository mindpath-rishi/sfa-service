import { ConflictException } from '@nestjs/common';
import { ClientSession, Connection } from 'mongoose';

/**
 * "Day started" lock.
 *
 * While a salesman's day is running (work session ACTIVE or PAUSED) the setup
 * that day depends on must not change underneath them: their position, the
 * van(s) in use, and any route with an active route session. Mid-day changes
 * go through the van / route change-request flows, which update the session
 * itself and are not affected by this guard.
 */

const ACTIVE_DAY_STATUSES = ['ACTIVE', 'PAUSED'];

export interface ActiveDayScope {
  /** salesman (work session user) or driver employee IDs */
  employeeIds?: (string | null | undefined)[];
  vanIds?: (string | null | undefined)[];
  routeIds?: (string | null | undefined)[];
}

const clean = (values?: (string | null | undefined)[]) => [
  ...new Set((values ?? []).filter(Boolean).map((v) => String(v).trim())),
];

/**
 * Throws 409 Conflict if any employee / van in scope is on an active day or
 * any route in scope has an active route session. Runs inside `session` when
 * given, so it sees the caller's transaction.
 */
export async function assertNotOnActiveDay(
  connection: Connection,
  scope: ActiveDayScope,
  action: string,
  session?: ClientSession | null,
): Promise<void> {
  const employeeIds = clean(scope.employeeIds);
  const vanIds = clean(scope.vanIds);
  const routeIds = clean(scope.routeIds);
  const options = {
    maxTimeMS: 10_000,
    ...(session ? { session } : {}),
  };

  if (employeeIds.length || vanIds.length) {
    const or: Record<string, unknown>[] = [];
    if (employeeIds.length) {
      or.push(
        { userId: { $in: employeeIds } },
        { driverEmployeeId: { $in: employeeIds } },
      );
    }
    if (vanIds.length) or.push({ vanId: { $in: vanIds } });

    const ws = await connection.collection('work_sessions').findOne(
      {
        status: { $in: ACTIVE_DAY_STATUSES },
        isDeleted: { $ne: true },
        $or: or,
      },
      {
        ...options,
        projection: {
          workSessionId: 1,
          userId: 1,
          userName: 1,
          vanId: 1,
          vanName: 1,
        },
      },
    );
    if (ws) {
      throw new ConflictException(
        `Cannot ${action}: ${ws.userName ?? ws.userId} has started the day ` +
          `with van ${ws.vanName ?? ws.vanId} (work session ${ws.workSessionId}). ` +
          `End the day first, or use a van change request.`,
      );
    }
  }

  if (routeIds.length) {
    const rs = await connection.collection('route_sessions').findOne(
      {
        routeId: { $in: routeIds },
        isActive: true,
        isDeleted: { $ne: true },
      },
      {
        ...options,
        projection: {
          routeSessionId: 1,
          routeId: 1,
          routeName: 1,
          userId: 1,
          userName: 1,
        },
      },
    );
    if (rs) {
      throw new ConflictException(
        `Cannot ${action}: route ${rs.routeName ?? rs.routeId} is in use today ` +
          `by ${rs.userName ?? rs.userId} (route session ${rs.routeSessionId}). ` +
          `End the route / day first, or use a route change request.`,
      );
    }
  }
}

/* ---------------- change detection ---------------- */

const ID_KEYS = [
  'customerId',
  'routeId',
  'sequence',
  'day',
  'fromDate',
  'toDate',
];

/** Comparable form: arrays order-insensitive, objects reduced to ID keys. */
const normalize = (value: unknown): unknown => {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return value.getTime();
  if (Array.isArray(value)) {
    return value.map((v) => JSON.stringify(normalize(v))).sort();
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of ID_KEYS) {
      if (obj[k] !== undefined) {
        const v = obj[k];
        out[k] =
          k === 'fromDate' || k === 'toDate'
            ? v
              ? new Date(v as string).getTime()
              : null
            : normalize(v);
      }
    }
    return Object.keys(out).length ? out : JSON.stringify(obj);
  }
  return String(value).trim();
};

/**
 * Fields of `dto` that are present AND differ from `existing`.
 * Re-sending unchanged values (full edit forms) is not a change.
 */
export function changedFields(
  dto: Record<string, any>,
  existing: Record<string, any> | null | undefined,
  fields: string[],
): string[] {
  return fields.filter(
    (f) =>
      dto?.[f] !== undefined &&
      JSON.stringify(normalize(dto[f])) !==
        JSON.stringify(normalize(existing?.[f])),
  );
}

/**
 * Throws 409 if the user on `vanId` has selected (active route session) any of
 * `routeIds` today. Other routes of the van can still be changed.
 */
export async function assertRoutesNotSelectedOnVan(
  connection: Connection,
  vanId: string,
  routeIds: (string | null | undefined)[],
  action: string,
  session?: ClientSession | null,
): Promise<void> {
  const ids = clean(routeIds);
  if (!vanId || !ids.length) return;
  const rs = await connection.collection('route_sessions').findOne(
    {
      vanId,
      routeId: { $in: ids },
      isActive: true,
      isDeleted: { $ne: true },
    },
    {
      maxTimeMS: 10_000,
      projection: {
        routeSessionId: 1,
        routeId: 1,
        routeName: 1,
        userName: 1,
        userId: 1,
      },
      ...(session ? { session } : {}),
    },
  );
  if (rs) {
    throw new ConflictException(
      `Cannot ${action}: ${rs.userName ?? rs.userId} has selected route ` +
        `${rs.routeName ?? rs.routeId} on this van today (route session ${rs.routeSessionId}). ` +
        `End the route / day first, or use a route change request.`,
    );
  }
}
