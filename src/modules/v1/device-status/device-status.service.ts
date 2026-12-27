import { BUSINESS_TIMEZONE } from '../../../core/config/timezone';
import { BadRequestException, HttpStatus, Injectable } from '@nestjs/common';
import { Model } from 'mongoose';
import { RequestContextStore } from 'src/core/context/request-context';
import { MongoService } from 'src/core/database/mongo/mongo.service';
import { TrackingSettingsService } from '../live-location/tracking-settings.service';
import {
  DeviceStatus,
  DeviceStatusSchema,
  OfflineLog,
  OfflineLogSchema,
} from 'src/core/database/mongo/schema/device-status.schema';
import {
  AppActivityDay,
  AppActivityDaySchema,
} from 'src/core/database/mongo/schema/app-activity-day.schema';
import {
  AppAliveDay,
  AppAliveDaySchema,
} from 'src/core/database/mongo/schema/app-alive-day.schema';
import { dayBounds } from '../live-location/day-route.service';
import {
  logIntervals,
  markAppAlive,
  slotIntervals,
  totalMinutes,
  uncovered,
  workWindows,
  type Interval,
} from '../live-location/app-alive';
import { DeviceHeartbeatDto } from './dto/device-heartbeat.dto';

const REPORT_TIMEZONE = BUSINESS_TIMEZONE;
const dayKey = (date: Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: REPORT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);

/** A device that has not sent a heartbeat for this long is shown as offline. */
export const DEVICE_STALE_MINUTES = 15;

export type DeviceStatusView = {
  batteryLevel: number | null;
  isCharging: boolean;
  lastActiveAt: string | null;
  networkStatus: 'ONLINE' | 'OFFLINE';
  lastOfflineAt: string | null;
  offlineMinutesToday: number;
  /** Last heartbeat received (sent every 5 min while the app runs and is online) */
  lastHeartbeatAt: string | null;
  /** Last location point / stationary ping received (also while the app is closed) */
  lastLocationAt: string | null;
  trackingHealth: {
    backgroundLocation: boolean | null;
    batteryUnrestricted: boolean | null;
    autostartConfirmed: boolean | null;
    reportedAt: string | null;
  } | null;
};

@Injectable()
export class DeviceStatusService {
  private readonly statusModel: Model<any>;
  private readonly offlineModel: Model<any>;
  private readonly activityDayModel: Model<any>;
  private readonly aliveModel: Model<AppAliveDay>;

  constructor(
    private readonly mongo: MongoService,
    private readonly trackingSettings: TrackingSettingsService,
  ) {
    this.statusModel = mongo.getModel(DeviceStatus.name, DeviceStatusSchema);
    this.offlineModel = mongo.getModel(OfflineLog.name, OfflineLogSchema);
    this.activityDayModel = mongo.getModel(
      AppActivityDay.name,
      AppActivityDaySchema,
    );
    this.aliveModel = mongo.getModel(AppAliveDay.name, AppAliveDaySchema);
  }

  async heartbeat(dto: DeviceHeartbeatDto) {
    const ctx: any = RequestContextStore.getStore();
    const userId = ctx?.userId;
    if (!userId)
      throw new BadRequestException('Authenticated user is required');

    const now = new Date();

    void markAppAlive(this.aliveModel, userId, [now.getTime()]);

    // Store no-internet periods (idempotent on userId + offlineFrom).
    let lastOfflineAt: Date | undefined;
    // All periods in one unordered bulk upsert (was one round trip each)
    const periods = (dto.offlinePeriods ?? [])
      .map((period) => {
        const from = new Date(period.from);
        const to = new Date(period.to);
        const durationMinutes =
          Math.round(((to.getTime() - from.getTime()) / 60_000) * 10) / 10;
        return { from, to, durationMinutes };
      })
      .filter(
        ({ from, to }) => to > from && to <= new Date(now.getTime() + 60_000),
      )
      // same start twice in one payload: keep the first (as sequential upserts did)
      .filter(
        (p, i, all) =>
          all.findIndex((q) => q.from.getTime() === p.from.getTime()) === i,
      );
    if (periods.length) {
      try {
        await this.offlineModel.bulkWrite(
          periods.map(({ from, to, durationMinutes }) => ({
            updateOne: {
              filter: { userId, offlineFrom: from },
              update: {
                $setOnInsert: {
                  userId,
                  workSessionId: dto.workSessionId,
                  offlineFrom: from,
                  offlineTo: to,
                  durationMinutes,
                },
              },
              upsert: true,
            },
          })),
          { ordered: false },
        );
      } catch (error: any) {
        // A concurrent heartbeat already stored some periods (unique index on
        // userId + offlineFrom): those are not new. Anything else is real.
        const writeErrors = [].concat(error?.writeErrors ?? []) as any[];
        const onlyDuplicates =
          writeErrors.length > 0 && writeErrors.every((w) => w?.code === 11000);
        if (!onlyDuplicates) throw error;
      }
    }
    for (const { from } of periods) {
      if (!lastOfflineAt || from > lastOfflineAt) lastOfflineAt = from;
    }

    const lastActiveAt = dto.lastActiveAt ? new Date(dto.lastActiveAt) : now;
    const activeAt = lastActiveAt > now ? now : lastActiveAt;

    // The day the app was last in use counts as an app-activity day
    // (attendance for roles without a work day). Upsert: one doc per day.
    if (!Number.isNaN(activeAt.getTime())) {
      await this.activityDayModel
        .updateOne(
          { userId, day: dayKey(activeAt) },
          {
            $min: { firstActiveAt: activeAt },
            $max: { lastActiveAt: activeAt },
          },
          { upsert: true },
        )
        .catch((error: any) => {
          // Two heartbeats racing to create the same day: the other one won.
          if (error?.code !== 11000) throw error;
        });
    }

    // One atomic write per heartbeat (no read first)
    await this.statusModel.updateOne(
      { userId },
      [
        {
          $set: {
            userId,
            userName: ctx?.name,
            ...(dto.batteryLevel !== undefined
              ? { batteryLevel: Math.round(dto.batteryLevel) }
              : {}),
            ...(dto.isCharging !== undefined
              ? { isCharging: dto.isCharging }
              : {}),
            lastActiveAt: lastActiveAt > now ? now : lastActiveAt,
            networkStatus: 'ONLINE',
            lastOnlineAt: now,
            ...(lastOfflineAt ? { lastOfflineAt } : {}),
            ...(dto.workSessionId ? { workSessionId: dto.workSessionId } : {}),
            ...(dto.appVersion ? { appVersion: dto.appVersion } : {}),
            ...(dto.trackingHealth
              ? {
                  trackingHealth: {
                    $literal: {
                      backgroundLocation:
                        dto.trackingHealth.backgroundLocation ?? null,
                      batteryUnrestricted:
                        dto.trackingHealth.batteryUnrestricted ?? null,
                      autostartConfirmed:
                        dto.trackingHealth.autostartConfirmed ?? null,
                      reportedAt: now,
                    },
                  },
                }
              : {}),
          },
        },
      ] as any,
      { upsert: true, updatePipeline: true },
    );

    // Tracking settings are sent only when the phone's copy is out of date.
    const trackingSettings = this.trackingSettings.forUser(userId);
    const settingsChanged = dto.trackingVersion !== trackingSettings.version;

    return {
      statusCode: HttpStatus.OK,
      message: 'Device status updated',
      data: settingsChanged ? { trackingSettings } : {},
    };
  }

  /** Working time today with the app closed or the phone off, per user. */
  private async offlineMinutesToday(userIds: string[]) {
    const today = dayKey(new Date());
    const { from, to } = dayBounds(today);
    const db = this.mongo.getDb();
    const byUser = { userId: { $in: userIds } };
    const [sessions, aliveDays, logs] = await Promise.all([
      db
        .collection('work_sessions')
        .find(
          {
            ...byUser,
            dayStartTime: { $gte: from, $lte: to },
            isDeleted: { $ne: true },
          },
          {
            projection: {
              userId: 1,
              dayStartTime: 1,
              dayEndTime: 1,
              status: 1,
            },
          },
        )
        .toArray(),
      this.aliveModel.find({ ...byUser, day: today }).lean(),
      this.offlineModel
        .find({ ...byUser, offlineTo: { $gt: from } })
        .select('userId offlineFrom offlineTo')
        .lean(),
    ]);
    const result = new Map<string, number>();
    for (const { userId, slots } of aliveDays) {
      if (!slots.length) continue;
      const active = slotIntervals(slots);
      // Nothing is known before the first contact of the day
      const first = Math.min(...active.map(([start]) => start));
      const windows = workWindows(
        sessions.filter((session) => session.userId === userId),
        Date.now(),
      )
        .map(([start, end]): Interval => [Math.max(start, first), end])
        .filter(([start, end]) => end > start);
      const noInternet = logIntervals(
        logs.filter((log: any) => log.userId === userId),
      );
      result.set(
        userId,
        Math.round(
          totalMinutes(uncovered(windows, [...active, ...noInternet])),
        ),
      );
    }
    return result;
  }

  /** Latest device status per user, for manager / TL / admin views. */
  async getByUserIds(
    userIds: string[],
  ): Promise<Map<string, DeviceStatusView>> {
    const ids = [...new Set(userIds.filter(Boolean))];
    const map = new Map<string, DeviceStatusView>();
    if (!ids.length) return map;
    const rows: any[] = await this.statusModel
      .find({ userId: { $in: ids } })
      .lean();
    const now = Date.now();
    const offlineToday = await this.offlineMinutesToday(ids);
    for (const row of rows) {
      const lastActive = row.lastActiveAt ? new Date(row.lastActiveAt) : null;
      // Online = any recent contact: app use, heartbeat or a location upload
      const lastContact = Math.max(
        lastActive?.getTime() ?? 0,
        row.lastOnlineAt ? new Date(row.lastOnlineAt).getTime() : 0,
        row.lastLocationAt ? new Date(row.lastLocationAt).getTime() : 0,
      );
      const stale =
        !lastContact || now - lastContact > DEVICE_STALE_MINUTES * 60_000;
      map.set(row.userId, {
        batteryLevel:
          row.batteryLevel === null || row.batteryLevel === undefined
            ? null
            : Number(row.batteryLevel),
        isCharging: Boolean(row.isCharging),
        lastActiveAt: lastActive ? lastActive.toISOString() : null,
        networkStatus: stale ? 'OFFLINE' : 'ONLINE',
        lastOfflineAt: row.lastOfflineAt
          ? new Date(row.lastOfflineAt).toISOString()
          : null,
        offlineMinutesToday: offlineToday.get(row.userId) ?? 0,
        lastHeartbeatAt: row.lastOnlineAt
          ? new Date(row.lastOnlineAt).toISOString()
          : null,
        lastLocationAt: row.lastLocationAt
          ? new Date(row.lastLocationAt).toISOString()
          : null,
        trackingHealth: row.trackingHealth
          ? {
              backgroundLocation: row.trackingHealth.backgroundLocation ?? null,
              batteryUnrestricted:
                row.trackingHealth.batteryUnrestricted ?? null,
              autostartConfirmed: row.trackingHealth.autostartConfirmed ?? null,
              reportedAt: row.trackingHealth.reportedAt
                ? new Date(row.trackingHealth.reportedAt).toISOString()
                : null,
            }
          : null,
      });
    }
    return map;
  }

  async findStatuses(userIds: string[]) {
    const map = await this.getByUserIds(userIds);
    return {
      statusCode: HttpStatus.OK,
      data: userIds.map((userId) => ({ userId, ...(map.get(userId) ?? null) })),
    };
  }

  async findOfflineLogs(query: {
    userId?: string;
    from?: string;
    to?: string;
  }) {
    const filter: Record<string, any> = {};
    if (query.userId) filter.userId = query.userId;
    if (query.from || query.to) {
      filter.offlineFrom = {
        ...(query.from ? { $gte: new Date(query.from) } : {}),
        ...(query.to ? { $lte: new Date(query.to) } : {}),
      };
    }
    const data = await this.offlineModel
      .find(filter)
      .sort({ offlineFrom: -1 })
      .limit(500)
      .lean();
    return { statusCode: HttpStatus.OK, data };
  }
}
