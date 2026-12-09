import { ConflictException } from '@nestjs/common';
import {
  assertNotOnActiveDay,
  assertRoutesNotSelectedOnVan,
  changedFields,
} from './active-day.guard';

describe('active-day guard', () => {
  const fakeConn = (hits: Record<string, any>) => {
    const calls: Record<string, any[]> = {};
    return {
      calls,
      collection: (name: string) => ({
        findOne: jest.fn(async (filter: any) => {
          (calls[name] ??= []).push(filter);
          return hits[name] ?? null;
        }),
      }),
    } as any;
  };

  it('blocks when the salesman or van is on an active day', async () => {
    const conn = fakeConn({
      work_sessions: {
        workSessionId: 'WS1',
        userName: 'Ravi',
        vanName: 'Van 7',
      },
    });
    await expect(
      assertNotOnActiveDay(
        conn,
        { employeeIds: ['E1'], vanIds: ['V7'] },
        'change vanIds of position P1',
      ),
    ).rejects.toThrow(ConflictException);
    expect(conn.calls.work_sessions[0]).toEqual({
      status: { $in: ['ACTIVE', 'PAUSED'] },
      isDeleted: { $ne: true },
      $or: [
        { userId: { $in: ['E1'] } },
        { driverEmployeeId: { $in: ['E1'] } },
        { vanId: { $in: ['V7'] } },
      ],
    });
  });

  it('blocks when the route has an active route session', async () => {
    const conn = fakeConn({
      route_sessions: { routeSessionId: 'RS1', routeName: 'North' },
    });
    await expect(
      assertNotOnActiveDay(conn, { routeIds: ['R1'] }, 'delete route R1'),
    ).rejects.toThrow(/route North is in use today/);
  });

  it('allows when nothing is active, and skips empty scopes', async () => {
    const conn = fakeConn({});
    await expect(
      assertNotOnActiveDay(
        conn,
        { employeeIds: [null, ''], vanIds: ['V1'], routeIds: ['R1'] },
        'x',
      ),
    ).resolves.toBeUndefined();
    const none = fakeConn({});
    await assertNotOnActiveDay(none, { employeeIds: [undefined] }, 'x');
    expect(none.calls.work_sessions).toBeUndefined();
  });

  describe('changedFields', () => {
    it('ignores unchanged values re-sent by an edit form', () => {
      expect(
        changedFields(
          { vanIds: ['V2', 'V1'], name: 'New name', status: 'ACTIVE' },
          { vanIds: ['V1', 'V2'], status: 'ACTIVE' },
          ['vanIds', 'status'],
        ),
      ).toEqual([]);
    });

    it('detects real changes, incl. object arrays by their IDs', () => {
      expect(
        changedFields(
          {
            employeeId: 'E2',
            associatedRoutes: [{ routeId: 'R1', day: 'MON', _id: 'x' }],
          },
          {
            employeeId: 'E1',
            associatedRoutes: [{ routeId: 'R2', day: 'MON', _id: 'y' }],
          },
          ['employeeId', 'associatedRoutes'],
        ),
      ).toEqual(['employeeId', 'associatedRoutes']);
    });

    it('treats null, undefined and empty string as the same', () => {
      expect(
        changedFields({ reportTo: '' }, { reportTo: null }, ['reportTo']),
      ).toEqual([]);
    });
  });

  describe('assertRoutesNotSelectedOnVan', () => {
    it('blocks only the route selected on that van', async () => {
      const conn = fakeConn({
        route_sessions: {
          routeSessionId: 'RS1',
          routeName: 'North',
          userName: 'Ravi',
        },
      });
      await expect(
        assertRoutesNotSelectedOnVan(conn, 'V1', ['R1'], 'remove route R1'),
      ).rejects.toThrow(/Ravi has selected route North/);
      expect(conn.calls.route_sessions[0]).toEqual({
        vanId: 'V1',
        routeId: { $in: ['R1'] },
        isActive: true,
        isDeleted: { $ne: true },
      });
    });

    it('allows when no touched route is selected (or none touched)', async () => {
      const conn = fakeConn({});
      await expect(
        assertRoutesNotSelectedOnVan(conn, 'V1', ['R2'], 'x'),
      ).resolves.toBeUndefined();
      const none = fakeConn({ route_sessions: { routeSessionId: 'RS1' } });
      await assertRoutesNotSelectedOnVan(none, 'V1', [], 'x');
      expect(none.calls.route_sessions).toBeUndefined();
    });
  });
});
