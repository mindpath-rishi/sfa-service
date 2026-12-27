import {
  BadRequestException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Model } from 'mongoose';
import { RequestContextStore } from 'src/core/context/request-context';
import { MongoService } from 'src/core/database/mongo/mongo.service';
import {
  WorkSession,
  WorkSessionSchema,
} from 'src/core/database/mongo/schema/work-session.schema';
import {
  DeviceStatus,
  DeviceStatusSchema,
} from 'src/core/database/mongo/schema/device-status.schema';

/** Device contact from location uploads is written at most this often per user. */
const BATTERY_WRITE_INTERVAL_MS = 60_000;
/** Queued (offline) points are old; only fresh points count as contact / battery. */
const BATTERY_MAX_POINT_AGE_MS = 2 * 60_000;
import { CreateLiveLocationDto } from './dto/create-live-location.dto';
import { LiveLocationQueryDto } from './dto/live-location-query.dto';
import { TrackLiveLocationDto } from './dto/track-live-location.dto';
import { LIVE_LOCATION } from './live-location.constants';
import {
  AppAliveDay,
  AppAliveDaySchema,
} from 'src/core/database/mongo/schema/app-alive-day.schema';
import { markAppAlive } from './app-alive';
import { LiveBroadcastFilter } from './live-broadcast.filter';
import { cleanTrail } from './location-fluctuation';
import { LocationPointsStore, type StoredPoint } from './location-points.store';
import { TrackingSettingsService } from './tracking-settings.service';

/** A day-end GPS fix may be captured just after the day-end time. */
const DAY_END_GRACE_MS = 2 * 60_000;

export type LiveLocationUpdate = {
  workSessionId: string;
  employeeId: string;
  vanId?: string;
  location: {
    latitude: number;
    longitude: number;
    accuracy: number | null;
    altitude: number | null;
    speed: number | null;
    heading: number | null;
    capturedAt: Date;
    source: string;
  };
};

@Injectable()
export class LiveLocationService {
  private readonly workSessionModel: Model<WorkSession>;
  private readonly deviceStatusModel: Model<DeviceStatus>;
  private readonly aliveModel: Model<AppAliveDay>;
  /** userId → last battery write (level, charging, time) */
  private readonly batteryWrites = new Map<
    string,
    { level: number | undefined; isCharging: boolean | undefined; at: number }
  >();
  /** workSessionId:userId → session check result (avoids a DB read per point) */
  private readonly sessionCheck = new Map<
    string,
    { ok: boolean; endedAt?: number; at: number }
  >();
  /** Set by the gateway: pushes points received over HTTP to live viewers too. */
  private realtimeListener?: (update: LiveLocationUpdate) => void;
  private readonly broadcastFilter = new LiveBroadcastFilter();

  setRealtimeListener(listener: (update: LiveLocationUpdate) => void) {
    this.realtimeListener = listener;
  }

  constructor(
    private readonly mongo: MongoService,
    private readonly pointsStore: LocationPointsStore,
    private readonly trackingSettings: TrackingSettingsService,
  ) {
    this.workSessionModel = mongo.getModel(WorkSession.name, WorkSessionSchema);
    this.deviceStatusModel = mongo.getModel(
      DeviceStatus.name,
      DeviceStatusSchema,
    );
    this.aliveModel = mongo.getModel(AppAliveDay.name, AppAliveDaySchema);
  }

  /**
   * Device contact from a location point or stationary ping: last location
   * time (online status while the app is closed) and battery (native Android
   * service sends it; no JS heartbeat runs while the app is closed).
   * Best effort; written at most once a minute per user unless battery changes.
   */
  async recordDeviceContact(
    userId: string,
    payload: Pick<TrackLiveLocationDto, 'batteryLevel' | 'isCharging'>,
    capturedAt?: Date | string | null,
  ) {
    const now = Date.now();
    const pointTime = capturedAt ? new Date(capturedAt).getTime() : now;
    // Queued offline points are old: they say nothing about being online now
    if (
      !Number.isFinite(pointTime) ||
      now - pointTime > BATTERY_MAX_POINT_AGE_MS
    ) {
      return;
    }

    const level = Number(payload.batteryLevel);
    const hasBattery = payload.batteryLevel != null && Number.isFinite(level);
    const rounded = hasBattery
      ? Math.round(Math.min(100, Math.max(0, level)))
      : undefined;

    const last = this.batteryWrites.get(userId);
    if (
      last &&
      last.level === rounded &&
      last.isCharging === payload.isCharging &&
      now - last.at < BATTERY_WRITE_INTERVAL_MS
    ) {
      return;
    }
    if (this.batteryWrites.size > 5000) this.batteryWrites.clear();
    this.batteryWrites.set(userId, {
      level: rounded,
      isCharging: payload.isCharging,
      at: now,
    });

    try {
      await this.deviceStatusModel.updateOne(
        { userId },
        {
          $set: {
            lastLocationAt: new Date(Math.min(pointTime, now)),
            ...(rounded !== undefined ? { batteryLevel: rounded } : {}),
            ...(rounded !== undefined && payload.isCharging !== undefined
              ? { isCharging: payload.isCharging }
              : {}),
          },
        },
        { upsert: true },
      );
    } catch {
      this.batteryWrites.delete(userId);
    }
  }

  /** The app was running at these times (also offline points sent later) */
  markAlive(userId: string, times: (Date | string | undefined)[]) {
    return markAppAlive(
      this.aliveModel,
      userId,
      times.map((time) => (time ? new Date(time).getTime() : Date.now())),
    );
  }

  /**
   * Whether a point should move the live marker: accurate enough for this user,
   * newer than the last one shown, and not an impossible GPS jump.
   */
  shouldBroadcast(update: LiveLocationUpdate) {
    const point = {
      employeeId: update.employeeId,
      workSessionId: update.workSessionId,
      latitude: update.location.latitude,
      longitude: update.location.longitude,
      accuracy: update.location.accuracy,
      capturedAt: update.location.capturedAt,
      speed: update.location.speed,
      source: update.location.source,
    };
    const reason = this.broadcastFilter.check(
      point,
      this.trackingSettings.forUser(update.employeeId).maxAccuracyM,
    );
    if (reason !== null) return false;
    // GPS fluctuation: the filter held the marker on its last position
    update.location.latitude = point.latitude;
    update.location.longitude = point.longitude;
    update.location.speed = point.speed ?? null;
    return true;
  }

  /** Build the real-time socket payload without waiting for MongoDB. */
  createRealtimeUpdate(
    payload: TrackLiveLocationDto,
    authenticatedUserId: string,
    authenticatedVanId?: string,
  ): LiveLocationUpdate {
    const latitude = Number(payload.location?.latitude);
    const longitude = Number(payload.location?.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new BadRequestException('Location is required');
    }
    if (!payload.workSessionId) {
      throw new BadRequestException('workSessionId is required');
    }

    const capturedAt = payload.location?.capturedAt
      ? new Date(payload.location.capturedAt)
      : new Date();
    if (Number.isNaN(capturedAt.getTime())) {
      throw new BadRequestException('capturedAt must be a valid date');
    }

    return {
      workSessionId: payload.workSessionId,
      employeeId: authenticatedUserId,
      vanId: authenticatedVanId,
      location: {
        latitude,
        longitude,
        accuracy: payload.location?.accuracy ?? null,
        altitude: payload.location?.altitude ?? null,
        speed: payload.location?.speed ?? null,
        heading: payload.location?.heading ?? null,
        capturedAt,
        source: payload.source || 'BACKGROUND',
      },
    };
  }

  /**
   * Stores the point in the time-series store, which keeps only points that
   * add information (movement, turns, a keep-alive while stopped).
   * Resolves true when the point will be stored.
   */
  async storePoint(update: LiveLocationUpdate): Promise<boolean> {
    const session = await this.userSession(
      update.workSessionId,
      update.employeeId,
    );
    if (!session.ok) {
      throw new NotFoundException('Work session not found');
    }
    // After day end the phone must not be tracked: drop the point (accepted,
    // so the device clears it) instead of drawing a route the day never had.
    if (this.afterDayEnd(session.endedAt, update.location.capturedAt))
      return false;
    return this.pointsStore.add({
      userId: update.employeeId,
      workSessionId: update.workSessionId,
      vanId: update.vanId,
      latitude: update.location.latitude,
      longitude: update.location.longitude,
      accuracy: update.location.accuracy,
      speed: update.location.speed,
      heading: update.location.heading,
      capturedAt: update.location.capturedAt,
      source: update.location.source,
    });
  }

  /** Captured after the day ended (small grace for the day-end fix itself). */
  private afterDayEnd(endedAt: number | undefined, capturedAt: Date | string) {
    if (endedAt == null) return false;
    const captured = new Date(capturedAt).getTime();
    return Number.isFinite(captured) && captured > endedAt + DAY_END_GRACE_MS;
  }

  /** The point's day exists and has already ended (user or auto-close). */
  async hasDayEnded(update: LiveLocationUpdate) {
    if (!update.workSessionId || !update.employeeId) return false;
    const session = await this.userSession(
      update.workSessionId,
      update.employeeId,
    );
    return (
      session.ok &&
      this.afterDayEnd(session.endedAt, update.location.capturedAt)
    );
  }

  /**
   * The session exists and belongs to the user (late offline points are
   * accepted), with its day-end time once ended.
   */
  private async userSession(workSessionId: string, userId: string) {
    const key = `${workSessionId}:${userId}`;
    const cached = this.sessionCheck.get(key);
    // A running day is re-read every minute so its day end is seen quickly
    const ttl = cached?.ok && cached.endedAt != null ? 10 * 60_000 : 60_000;
    if (cached && Date.now() - cached.at < ttl) return cached;
    const session = await this.workSessionModel
      .findOne({ workSessionId, userId, isDeleted: false } as any, {
        dayEndTime: 1,
        status: 1,
      })
      .lean<{ dayEndTime?: Date; status?: string }>();
    const end = session?.dayEndTime
      ? new Date(session.dayEndTime).getTime()
      : NaN;
    const result = {
      ok: Boolean(session),
      endedAt: Number.isFinite(end) ? end : undefined,
      at: Date.now(),
    };
    if (this.sessionCheck.size > 5000) this.sessionCheck.clear();
    this.sessionCheck.set(key, result);
    return result;
  }

  /**
   * Offline periods reported by the phone (no internet), shown on the route
   * timeline. Idempotent: the same start is stored once (unique index), a
   * repeat only extends its end.
   */
  async recordOfflinePeriods(
    periods: {
      from: string;
      to: string;
      workSessionId?: string;
      reason?: string;
    }[],
  ) {
    const userId = RequestContextStore.getStore()?.userId;
    if (!userId)
      throw new BadRequestException('Authenticated user is required');
    const collection = this.mongo.getDb().collection('user_offline_logs');
    const now = Date.now();
    let saved = 0;
    for (const period of periods) {
      const from = new Date(period.from);
      const to = new Date(Math.min(new Date(period.to).getTime(), now));
      const minutes = (to.getTime() - from.getTime()) / 60_000;
      // Under a minute is a blip; over a day is a clock or storage error.
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 24 * 60)
        continue;
      await collection.updateOne(
        { userId, offlineFrom: from },
        {
          $max: {
            offlineTo: to,
            durationMinutes: Math.round(minutes * 10) / 10,
          },
          $setOnInsert: {
            userId,
            offlineFrom: from,
            ...(period.workSessionId
              ? { workSessionId: period.workSessionId }
              : {}),
            ...(period.reason ? { reason: period.reason } : {}),
            createdAt: new Date(),
          },
          $set: { updatedAt: new Date() },
        },
        { upsert: true },
      );
      saved += 1;
    }
    return {
      statusCode: HttpStatus.CREATED,
      message: 'Offline periods saved',
      data: { saved },
    };
  }

  async track(payload: TrackLiveLocationDto, authenticatedUserId?: string) {
    const userId =
      authenticatedUserId || RequestContextStore.getStore()?.userId;
    if (!userId)
      throw new BadRequestException('Authenticated user is required');
    const locations = payload.locations?.length
      ? payload.locations
      : payload.location
        ? [payload.location]
        : [];
    if (!locations.length)
      throw new BadRequestException('Location is required');

    const newestCapturedAt = locations
      .map((l) => (l.capturedAt ? new Date(l.capturedAt).getTime() : NaN))
      .filter(Number.isFinite)
      .sort((a, b) => b - a)[0];
    void this.recordDeviceContact(
      userId,
      payload,
      newestCapturedAt ? new Date(newestCapturedAt) : null,
    );
    void this.markAlive(
      userId,
      locations.map((l) => l.capturedAt),
    );

    const updates: LiveLocationUpdate[] = [];
    let persistedCount = 0;
    let dayEnded = false;
    // Keep batch persistence sequential. Concurrent points for the same work
    // session intentionally share an in-flight guard and would otherwise be
    // collapsed into the first write.
    for (const location of locations) {
      const update = this.createRealtimeUpdate(
        { ...payload, locations: undefined, location },
        userId,
        RequestContextStore.getStore()?.vanId,
      );
      // Day ended (by the user or the nightly auto-close): tell the phone to
      // stop tracking; the point is neither shown nor stored.
      if (await this.hasDayEnded(update).catch(() => false)) {
        dayEnded = true;
        continue;
      }
      updates.push(update);
      // Stationary ping: online status + live marker only, never a route point
      if (payload.ping) continue;
      if (await this.storePoint(update)) persistedCount += 1;
    }
    // Background / offline batches arrive over HTTP; broadcast them so the
    // portal stays real time (in capture order, so trails grow correctly).
    // Inaccurate, late or jumping points are stored (if storage keeps them) but
    // never move the live marker.
    if (this.realtimeListener) {
      for (const update of [...updates].sort(
        (a, b) =>
          new Date(a.location.capturedAt).getTime() -
          new Date(b.location.capturedAt).getTime(),
      )) {
        if (!this.shouldBroadcast(update)) continue;
        try {
          this.realtimeListener(update);
        } catch {
          /* live delivery is best effort */
        }
      }
    }

    return {
      statusCode: HttpStatus.OK,
      dayEnded,
      message: persistedCount
        ? LIVE_LOCATION.CREATED
        : dayEnded
          ? 'Day ended'
          : 'Location received',
      data: payload.locations
        ? { received: updates.length, persisted: persistedCount }
        : updates[0],
    };
  }

  async create(payload: CreateLiveLocationDto) {
    const update: LiveLocationUpdate = {
      workSessionId: payload.workSessionId,
      employeeId: payload.userId,
      vanId: payload.vanId,
      location: {
        latitude: payload.latitude,
        longitude: payload.longitude,
        accuracy: payload.accuracy ?? null,
        altitude: payload.altitude ?? null,
        speed: payload.speed ?? null,
        heading: payload.heading ?? null,
        capturedAt: payload.capturedAt
          ? new Date(payload.capturedAt)
          : new Date(),
        source: payload.source || 'BACKGROUND',
      },
    };
    await this.storePoint(update);
    return {
      statusCode: HttpStatus.CREATED,
      message: LIVE_LOCATION.CREATED,
      data: update,
    };
  }

  /** Stored points, filtered by user / session / time range (newest first, max 5000). */
  async findAll(query: LiveLocationQueryDto) {
    const filter: Record<string, unknown> = {};
    if (query.userId) filter['m.userId'] = query.userId;
    if (query.workSessionId) filter['m.workSessionId'] = query.workSessionId;
    if (query.startDate || query.endDate) {
      filter.t = {
        ...(query.startDate ? { $gte: new Date(query.startDate) } : {}),
        ...(query.endDate ? { $lte: new Date(query.endDate) } : {}),
      };
    }
    await this.pointsStore.flush();
    const points = await this.pointsStore.collection
      .find(filter, { projection: { _id: 0 } })
      .sort({ t: -1 })
      .limit(5000)
      .toArray();
    return {
      statusCode: HttpStatus.OK,
      message: LIVE_LOCATION.FETCHED,
      data: points.map((point) => this.fromStored(point)),
    };
  }

  async findForSessions(
    workSessionIds: string[],
    startDate: Date,
    endDate: Date,
  ) {
    const points = await this.pointsStore.findBySessions(
      workSessionIds,
      startDate,
      endDate,
    );
    // Bad fixes are not part of the trail shown on the live map
    const bySession = new Map<string, StoredPoint[]>();
    for (const point of points) {
      const list = bySession.get(point.m.workSessionId) ?? [];
      list.push(point);
      bySession.set(point.m.workSessionId, list);
    }
    return [...bySession.values()].flatMap((list) =>
      cleanTrail(
        list
          .map((point) => ({
            point,
            lat: point.lat,
            lng: point.lng,
            t: new Date(point.t).getTime(),
            acc: point.acc,
            spd: point.spd,
          }))
          .sort((a, b) => a.t - b.t),
      ).map(({ point, lat, lng }) => ({
        ...this.fromStored(point),
        latitude: lat,
        longitude: lng,
      })),
    );
  }

  async findLatestForSession(workSessionId?: string) {
    if (!workSessionId) return null;
    const stored = await this.pointsStore.findLatest(workSessionId);
    return stored ? this.fromStored(stored) : null;
  }

  private fromStored(point: StoredPoint) {
    return {
      userId: point.m.userId,
      workSessionId: point.m.workSessionId,
      vanId: point.m.vanId,
      latitude: point.lat,
      longitude: point.lng,
      accuracy: point.acc ?? null,
      speed: point.spd ?? null,
      heading: point.hdg ?? null,
      capturedAt: point.t,
    };
  }
}
