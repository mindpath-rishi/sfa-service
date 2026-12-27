import { BUSINESS_TIMEZONE } from '../../../core/config/timezone';
import { Types } from 'mongoose';
/**
 * Day route of a field user
 * -------------------------
 * Builds everything the portal needs to replay a user's day on the map:
 *  - cleaned GPS trail (bad accuracy / GPS spikes removed) with timestamps,
 *  - road-matched path (own OSRM server, cached; see RoadSnapService),
 *  - stops (stayed ≥ stopMinMinutes within stopRadiusM, admin settings),
 *  - shop visits with order value / no-sale reason,
 *  - a time-ordered timeline (day start → travel → visits / stops → day end),
 *  - day stats (distance, driving / visit / idle time, sales).
 * Points come from the time-series store (live_location_points).
 */
import {
  BadRequestException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MongoService } from 'src/core/database/mongo/mongo.service';
import { LocationPointsStore } from './location-points.store';
import { TrackingSettingsService } from './tracking-settings.service';
import { PlaceNameService } from './place-name.service';
import { APP_ALIVE_COLLECTION } from 'src/core/database/mongo/schema/app-alive-day.schema';
import {
  logIntervals,
  slotIntervals,
  totalMinutes,
  uncovered,
  workWindows,
  type Interval,
} from './app-alive';
import { BACKGROUND_MIN_ACCURACY_LIMIT_M } from './location-drift';
import { cleanTrail } from './location-fluctuation';
import {
  distanceMeters,
  RoadSnapService,
  type TrackPoint,
} from './road-snap.service';

const MAX_SPEED_KMH = 160;
const VISIT_MATCH_METERS = 150;

type Point = TrackPoint & { accuracy?: number; speed?: number };

export type TimelineEvent = {
  id: string;
  type:
    | 'DAY_START'
    | 'VISIT'
    | 'STOP'
    | 'DAY_END'
    | 'TRAVEL'
    | 'OFFLINE'
    | 'NOT_TRACKED';
  title: string;
  subtitle?: string;
  start: string;
  end?: string;
  durationMinutes?: number;
  latitude?: number;
  longitude?: number;
  /** Stops: nearest shop or address, when known */
  placeName?: string;
  distanceKm?: number;
  /** Travel: leg still running (day active, next visit/stop not started) */
  inProgress?: boolean;
  // visits
  visitId?: string;
  outletId?: string;
  outcome?: 'ORDER' | 'NO_SALE' | 'VISITED';
  orderValue?: number;
  orderCount?: number;
  sequence?: number;
};

const TIMEZONE = BUSINESS_TIMEZONE;

/** YYYY-MM-DD of an instant in the business timezone. */
export const dayKey = (instant: Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);

/** Offset of the business timezone from UTC at an instant, in ms. */
const zoneOffsetMs = (instant: Date) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
};

/** Start / end instants of a business day. */
export const dayBounds = (date: string) => {
  const [year, month, day] = date.split('-').map(Number);
  const midnightUtc = Date.UTC(year, month - 1, day);
  const from = new Date(midnightUtc - zoneOffsetMs(new Date(midnightUtc)));
  return { from, to: new Date(from.getTime() + 86_400_000 - 1) };
};

const round = (value: number, digits = 2) => Number(value.toFixed(digits));
/** A gap longer than this before leaving a stop means tracking was off. */
type StopSpan = {
  latitude: number;
  longitude: number;
  start: string;
  end: string;
  durationMinutes: number;
};

/**
 * Removes from each stop the time covered by a shop visit within
 * VISIT_MATCH_METERS. Parts left before / after a visit are kept when they
 * still last at least `minMinutes`. An open visit covers until the stop ends.
 */
export function trimStopsByVisits(
  stops: StopSpan[],
  visits: Pick<TimelineEvent, 'latitude' | 'longitude' | 'start' | 'end'>[],
  minMinutes: number,
): StopSpan[] {
  const result: StopSpan[] = [];
  for (const stop of stops) {
    let pieces: [number, number][] = [
      [new Date(stop.start).getTime(), new Date(stop.end).getTime()],
    ];
    for (const visit of visits) {
      if (visit.latitude == null || visit.longitude == null) continue;
      if (
        distanceMeters(
          [stop.latitude, stop.longitude],
          [visit.latitude, visit.longitude],
        ) > VISIT_MATCH_METERS
      )
        continue;
      const from = new Date(visit.start).getTime();
      const to = visit.end ? new Date(visit.end).getTime() : Infinity;
      pieces = pieces.flatMap(([start, end]): [number, number][] => {
        if (to <= start || from >= end) return [[start, end]];
        const left: [number, number][] = [];
        if (from > start) left.push([start, from]);
        if (to < end) left.push([to, end]);
        return left;
      });
    }
    for (const [start, end] of pieces) {
      const minutes = (end - start) / 60_000;
      if (minutes >= minMinutes)
        result.push({
          ...stop,
          start: new Date(start).toISOString(),
          end: new Date(end).toISOString(),
          durationMinutes: minutes,
        });
    }
  }
  return result;
}

/** Points further apart than this leave the time between them untracked. */
const TRACKED_MAX_GAP_MS = 10 * 60_000;
/** Untracked stretches this long are listed on the timeline. */
const NOT_TRACKED_EVENT_MIN_MS = 15 * 60_000;

const STOP_DEPARTURE_MAX_GAP_MS = 2 * 60 * 60 * 1000;

const minutesBetween = (a: Date, b: Date) =>
  (b.getTime() - a.getTime()) / 60000;

/**
 * Puts every fix taken during a stop on the stop's place, so the wander of a
 * parked phone does not show as movement. Times are kept.
 */
export const settleStops = <
  T extends { latitude: number; longitude: number; capturedAt: Date },
>(
  points: T[],
  stops: StopSpan[],
  radiusM: number,
): T[] => {
  const spans = stops.map((stop) => ({
    ...stop,
    from: new Date(stop.start).getTime(),
    to: new Date(stop.end).getTime(),
  }));
  return points.map((point) => {
    const t = point.capturedAt.getTime();
    const stop = spans.find(
      (span) =>
        t >= span.from &&
        // The end is usually the first fix outside: that one is real movement
        (t < span.to ||
          (t === span.to &&
            distanceMeters(
              [span.latitude, span.longitude],
              [point.latitude, point.longitude],
            ) <= radiusM)),
    );
    return stop
      ? { ...point, latitude: stop.latitude, longitude: stop.longitude }
      : point;
  });
};

const validLocation = (
  location?: { latitude?: number; longitude?: number } | null,
) =>
  location &&
  Number.isFinite(location.latitude) &&
  Number.isFinite(location.longitude) &&
  !(location.latitude === 0 && location.longitude === 0)
    ? { latitude: location.latitude!, longitude: location.longitude! }
    : undefined;

/** Tracked point closest in time (within 10 min) to `at`. */
const nearestPoint = (
  points: { latitude: number; longitude: number; capturedAt: Date }[],
  at: Date,
) => {
  let best: (typeof points)[number] | undefined;
  let bestGap = 10 * 60_000;
  for (const point of points) {
    const gap = Math.abs(point.capturedAt.getTime() - at.getTime());
    if (gap <= bestGap) {
      best = point;
      bestGap = gap;
    }
  }
  return best && { latitude: best.latitude, longitude: best.longitude };
};

@Injectable()
export class DayRouteService {
  constructor(
    private readonly mongo: MongoService,
    private readonly pointsStore: LocationPointsStore,
    private readonly roadSnap: RoadSnapService,
    private readonly trackingSettings: TrackingSettingsService,
    private readonly placeNames: PlaceNameService,
  ) {}

  async getDayRoute(employeeId: string, date?: string) {
    if (!employeeId) throw new BadRequestException('employeeId is required');
    const dayString = date || dayKey(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayString))
      throw new BadRequestException('Invalid date');
    const { from, to } = dayBounds(dayString);

    const db = this.mongo.getDb();
    const [employee, sessions] = await Promise.all([
      db
        .collection('employees')
        .findOne(
          { employeeId },
          { projection: { _id: 0, employeeId: 1, name: 1, mobile: 1 } },
        ),
      db
        .collection('work_sessions')
        .find({
          userId: employeeId,
          dayStartTime: { $gte: from, $lte: to },
          isDeleted: { $ne: true },
        })
        .sort({ dayStartTime: 1 })
        .toArray(),
    ]);
    if (!employee) throw new NotFoundException('User not found');

    const sessionIds = sessions.map((session) => String(session.workSessionId));
    const dayEnd = sessions.reduce<Date | null>(
      (latest, session) =>
        session.dayEndTime && (!latest || session.dayEndTime > latest)
          ? new Date(session.dayEndTime)
          : latest,
      null,
    );
    const active = sessions.some(
      (session) => String(session.status).toUpperCase() === 'ACTIVE',
    );
    // A day left open counts until now, but never past the day being viewed.
    const until = active
      ? new Date(Math.min(Date.now(), to.getTime()))
      : (dayEnd ?? to);

    /* ---------------- GPS points ---------------- */
    const pointsWindowEnd = active ? new Date() : to;
    const rawPoints: Point[] = (
      await this.pointsStore.findBySessions(sessionIds, from, pointsWindowEnd)
    ).map((point) => ({
      latitude: point.lat,
      longitude: point.lng,
      capturedAt: new Date(point.t),
      accuracy: point.acc,
      speed: point.spd,
    }));
    let points = this.clean(rawPoints);

    /* ---------------- snapped path (cached per session) ---------------- */
    const pointsOfSession = (session: (typeof sessions)[number]) =>
      points.filter(
        (point) =>
          point.capturedAt >= new Date(session.dayStartTime) &&
          (!session.dayEndTime ||
            point.capturedAt <= new Date(session.dayEndTime)),
      );
    // Per work session: nothing is tracked between a day end and a restart,
    // so a stop never runs across it.
    const sessionStops = await Promise.all(
      sessions.map(async (session) => {
        const sessionPoints = pointsOfSession(session);
        const running = String(session.status).toUpperCase() === 'ACTIVE';
        return this.detectStops(
          sessionPoints,
          await this.openStopUntil(employeeId, sessionPoints, session, running),
        );
      }),
    );
    // Wander during a stop is neither drawn on the map nor counted as distance
    if (this.trackingSettings.current.fluctuationFilterEnabled)
      points = settleStops(
        points,
        sessionStops.flat(),
        this.trackingSettings.current.stopRadiusM,
      );

    const snappedSegments = await Promise.all(
      sessions.map((session) => {
        const sessionPoints = pointsOfSession(session);
        return this.roadSnap.snap(
          `ws:${session.workSessionId}`,
          sessionPoints,
          String(session.status).toUpperCase() !== 'ACTIVE',
        );
      }),
    );

    /* ---------------- visits + orders ---------------- */
    const visits = sessionIds.length
      ? await db
          .collection('shop_visits')
          .find({
            workSessionId: { $in: sessionIds },
            isDeleted: { $ne: true },
          })
          .sort({ checkInTime: 1 })
          .toArray()
      : [];
    const visitIds = visits.map((visit) => String(visit.visitId));
    const [sales, nonSales] = visitIds.length
      ? await Promise.all([
          db
            .collection('sales')
            .find(
              { visitId: { $in: visitIds }, status: { $ne: 'RETURNED' } },
              { projection: { _id: 0, visitId: 1, totalValue: 1 } },
            )
            .toArray(),
          db
            .collection('non_sale')
            .find(
              { visitId: { $in: visitIds } },
              { projection: { _id: 0, visitId: 1, reasonId: 1, remark: 1 } },
            )
            .toArray(),
        ])
      : [[], []];
    const salesByVisit = new Map<string, { value: number; count: number }>();
    for (const sale of sales) {
      const entry = salesByVisit.get(sale.visitId) ?? { value: 0, count: 0 };
      entry.value += Number(sale.totalValue) || 0;
      entry.count += 1;
      salesByVisit.set(sale.visitId, entry);
    }
    const nonSaleByVisit = new Map(nonSales.map((row) => [row.visitId, row]));

    // Shop names: visits synced without outletName would show the outletId.
    const outletIds = [
      ...new Set(visits.map((visit) => String(visit.outletId ?? ''))),
    ].filter(Boolean);
    const objectIds = outletIds
      .filter((id) => id.length === 24 && Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    const customers = outletIds.length
      ? await db
          .collection('customer_master')
          .find(
            {
              $or: [
                { customerId: { $in: outletIds } },
                ...(objectIds.length ? [{ _id: { $in: objectIds } }] : []),
              ],
            },
            { projection: { _id: 1, customerId: 1, name: 1 } },
          )
          .toArray()
      : [];
    const customerNames = new Map<string, string>();
    for (const customer of customers) {
      if (!customer.name) continue;
      customerNames.set(String(customer.customerId), String(customer.name));
      customerNames.set(String(customer._id), String(customer.name));
    }

    const visitEvents: TimelineEvent[] = visits.map((visit, index) => {
      const start = new Date(visit.checkInTime);
      const end = visit.checkOutTime ? new Date(visit.checkOutTime) : undefined;
      const order = salesByVisit.get(String(visit.visitId));
      const nonSale = nonSaleByVisit.get(String(visit.visitId));
      // Where the visit was ended (check-out GPS), never the customer's saved
      // location; fall back to check-in, then the nearest tracked point.
      const location =
        validLocation(visit.checkOutLocation) ??
        validLocation(visit.checkInLocation) ??
        nearestPoint(points, end ?? start);
      return {
        id: `visit-${visit.visitId}`,
        type: 'VISIT',
        title:
          customerNames.get(String(visit.outletId)) ||
          visit.outletName ||
          'Unknown shop',
        subtitle:
          (order
            ? `Order ${order.count > 1 ? `×${order.count}` : ''}`.trim()
            : nonSale
              ? `No sale${nonSale.remark ? ` · ${nonSale.remark}` : ''}`
              : 'Visited') + (visit.autoClosed ? ' · Closed at day end' : ''),
        start: start.toISOString(),
        end: end?.toISOString(),
        durationMinutes: end ? round(minutesBetween(start, end), 1) : undefined,
        latitude: location?.latitude,
        longitude: location?.longitude,
        visitId: visit.visitId,
        outletId: visit.outletId,
        outcome: order ? 'ORDER' : nonSale ? 'NO_SALE' : 'VISITED',
        orderValue: order ? round(order.value) : undefined,
        orderCount: order?.count,
        sequence: index + 1,
      };
    });

    /* ---------------- stops (not at a visited shop) ---------------- */
    // The time spent inside a shop visit at the same place is shown as the
    // visit (with its order). Only that time is cut out of the stop: waiting
    // before or after the visit stays on the timeline as a stop.
    const stops = trimStopsByVisits(
      sessionStops.flat(),
      visitEvents,
      this.trackingSettings.current.stopMinMinutes,
    );
    const stopNames = await this.placeNames.namesFor(stops);
    const stopEvents: TimelineEvent[] = stops.map((stop, index) => ({
      id: `stop-${index}`,
      type: 'STOP',
      title: stopNames[index] ?? 'Stopped',
      placeName: stopNames[index],
      subtitle: `${Math.round(stop.durationMinutes)} min idle`,
      start: stop.start,
      end: stop.end,
      durationMinutes: round(stop.durationMinutes, 1),
      latitude: stop.latitude,
      longitude: stop.longitude,
    }));

    /* ---------------- day start / end ---------------- */
    const edgeEvents: TimelineEvent[] = [];
    sessions.forEach((session, index) => {
      const startLocation = session.dayStartLocation;
      edgeEvents.push({
        id: `start-${session.workSessionId}`,
        type: 'DAY_START',
        title: index ? 'Day restarted' : 'Day started',
        subtitle: session.vanName || session.vanId,
        start: new Date(session.dayStartTime).toISOString(),
        latitude: startLocation?.latitude ?? points[0]?.latitude,
        longitude: startLocation?.longitude ?? points[0]?.longitude,
      });
      if (session.dayEndTime) {
        const endLocation = session.dayEndLocation;
        const lastPoint = points
          .filter((p) => p.capturedAt <= new Date(session.dayEndTime))
          .at(-1);
        edgeEvents.push({
          id: `end-${session.workSessionId}`,
          type: 'DAY_END',
          title: session.autoClosed ? 'Day auto-closed by system' : 'Day ended',
          ...(session.autoClosed
            ? {
                subtitle:
                  session.autoCloseReason ||
                  'Day not ended by user; closed automatically',
              }
            : {}),
          start: new Date(session.dayEndTime).toISOString(),
          latitude: endLocation?.latitude ?? lastPoint?.latitude,
          longitude: endLocation?.longitude ?? lastPoint?.longitude,
        });
      }
    });

    const anchors = [...edgeEvents, ...visitEvents, ...stopEvents].sort(
      (a, b) => new Date(a.start).getTime() - new Date(b.start).getTime(),
    );

    // Travel legs between consecutive anchors, measured along the trail.
    const settings = this.trackingSettings.current;
    const timeline: TimelineEvent[] = [];
    const pushTravel = (
      id: string,
      legStart: Date,
      legEnd: Date,
      inProgress: boolean,
    ) => {
      if (legEnd <= legStart) return;
      const legPoints = points.filter(
        (p) => p.capturedAt >= legStart && p.capturedAt <= legEnd,
      );
      const km = this.travelKm(legPoints);
      if (km < 0.05) return;
      // Fluctuation "trip": barely any distance and no real movement
      if (
        settings.fluctuationFilterEnabled &&
        km * 1000 < settings.fluctuationLegMinM &&
        this.movingMinutes(legPoints) < 1
      )
        return;
      timeline.push({
        id,
        type: 'TRAVEL',
        title: inProgress
          ? `Travelling now · ${round(km, 1)} km`
          : `Travelled ${round(km, 1)} km`,
        ...(inProgress ? { inProgress: true } : {}),
        start: legStart.toISOString(),
        end: legEnd.toISOString(),
        // Time actually moving in this leg (not waiting / parked / GPS gaps)
        durationMinutes: round(
          Math.min(
            minutesBetween(legStart, legEnd),
            this.movingMinutes(legPoints),
          ),
          1,
        ),
        distanceKm: round(km, 2),
      });
    };
    anchors.forEach((event, index) => {
      timeline.push(event);
      const next = anchors[index + 1];
      if (!next) return;
      pushTravel(
        `travel-${index}`,
        new Date(event.end ?? event.start),
        new Date(next.start),
        false,
      );
    });

    // Leg still being driven: there is no next visit/stop yet, so show the
    // trail from the last event up to the latest GPS fix.
    const lastAnchor = anchors.at(-1);
    const lastPoint = points.at(-1);
    const insideOpenVisit = lastAnchor?.type === 'VISIT' && !lastAnchor.end;
    if (
      active &&
      lastAnchor &&
      lastPoint &&
      lastAnchor.type !== 'DAY_END' &&
      !insideOpenVisit
    ) {
      pushTravel(
        'travel-current',
        new Date(lastAnchor.end ?? lastAnchor.start),
        lastPoint.capturedAt,
        true,
      );
    }

    /* ---------------- offline (app closed / phone off) ---------------- */
    // Shown alongside, they do not split travel legs. Time without internet or
    // in Offline Mode (reported by the phone) is work, not offline time.
    const [alive, noInternetLogs] = await Promise.all([
      db
        .collection(APP_ALIVE_COLLECTION)
        .findOne({ userId: employeeId, day: dayString }),
      db
        .collection('user_offline_logs')
        .find({
          userId: employeeId,
          offlineFrom: { $lt: until },
          offlineTo: { $gt: from },
        })
        .toArray(),
    ]);
    const slots = slotIntervals(alive?.slots as number[] | undefined);
    // Before the phone's first slot (days recorded before slots existed) a stop
    // is the only sign that a parked phone was on.
    const firstSlot = Math.min(...slots.map(([start]) => start));
    const offlineGaps = uncovered(workWindows(sessions, until.getTime()), [
      ...slots,
      ...logIntervals(noInternetLogs),
      ...points.map((p): Interval => {
        const t = p.capturedAt.getTime();
        return [t, t];
      }),
      ...stopEvents
        .filter((stop) => stop.end)
        .map(
          (stop): Interval => [
            new Date(stop.start).getTime(),
            Math.min(new Date(stop.end!).getTime(), firstSlot),
          ],
        ),
    ]);
    const offlineMinutes = totalMinutes(offlineGaps);
    offlineGaps.forEach(([start, end], index) => {
      const minutes = (end - start) / 60_000;
      timeline.push({
        id: `offline-${index}`,
        type: 'OFFLINE',
        title: 'Offline · app not active',
        subtitle: `${Math.round(minutes)} min app closed or phone off`,
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        durationMinutes: round(minutes, 1),
      });
    });
    /* ---------------- app running, but no location ---------------- */
    const tracking = this.trackingCoverage(sessions, points, stopEvents, to);
    const notTrackedGaps = uncovered(
      tracking.gaps.map(
        (gap): Interval => [gap.start.getTime(), gap.end.getTime()],
      ),
      offlineGaps,
      NOT_TRACKED_EVENT_MIN_MS,
    );
    notTrackedGaps.forEach(([start, end], index) => {
      const minutes = (end - start) / 60_000;
      timeline.push({
        id: `not-tracked-${index}`,
        type: 'NOT_TRACKED',
        title: 'Location not tracked',
        subtitle: `${Math.round(minutes)} min without location`,
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        durationMinutes: round(minutes, 1),
      });
    });
    if (offlineGaps.length || notTrackedGaps.length)
      timeline.sort(
        (a, b) => new Date(a.start).getTime() - new Date(b.start).getTime(),
      );

    /* ---------------- stats ---------------- */
    const firstStart = sessions[0] ? new Date(sessions[0].dayStartTime) : null;
    const workingMinutes = firstStart
      ? Math.max(0, minutesBetween(firstStart, until))
      : 0;
    const visitMinutes = visitEvents.reduce(
      (sum, v) => sum + (v.durationMinutes ?? 0),
      0,
    );
    const idleMinutes = stopEvents.reduce(
      (sum, s) => sum + (s.durationMinutes ?? 0),
      0,
    );
    // Driving time: only intervals where the van was moving, per session
    const travelMinutes = sessions.reduce(
      (sum, session) => sum + this.movingMinutes(pointsOfSession(session)),
      0,
    );
    // Per session (no jump between sessions): road length when matched to
    // roads, otherwise the cleaned GPS trail without spikes and jitter.
    const distanceKm = sessions.reduce((sum, session, index) => {
      const segment = snappedSegments[index];
      if (segment?.snapped && segment.path.length > 1) {
        let meters = 0;
        for (let i = 1; i < segment.path.length; i += 1) {
          meters += distanceMeters(segment.path[i - 1], segment.path[i]);
        }
        return sum + meters / 1000;
      }
      return sum + this.travelKm(pointsOfSession(session));
    }, 0);
    // Speeds: GPS speed spikes (bad fixes) are left out; the top speed is the
    // 95th percentile of reliable readings, the average is distance ÷ time on
    // the road (not the mean of samples, which over-counts slow crawling).
    const reliableKmh = points
      .filter(
        (p) =>
          p.speed != null &&
          p.speed * 3.6 >= 3 &&
          p.speed * 3.6 <= MAX_SPEED_KMH &&
          (p.accuracy == null || p.accuracy <= 50),
      )
      .map((p) => (p.speed ?? 0) * 3.6)
      .sort((a, b) => a - b);
    const maxSpeedKmh = reliableKmh.length
      ? reliableKmh[
          Math.min(
            reliableKmh.length - 1,
            Math.floor(reliableKmh.length * 0.95),
          )
        ]
      : 0;
    const avgMovingSpeedKmh =
      travelMinutes > 1 && distanceKm > 0
        ? Math.min(
            maxSpeedKmh || MAX_SPEED_KMH,
            distanceKm / (travelMinutes / 60),
          )
        : 0;

    return {
      statusCode: HttpStatus.OK,
      message: 'Day route fetched',
      data: {
        employee: { employeeId, name: employee.name, mobile: employee.mobile },
        date: dayString,
        active,
        sessions: sessions.map((session) => ({
          workSessionId: session.workSessionId,
          vanId: session.vanId,
          vanName: session.vanName,
          status: session.status,
          dayStartTime: session.dayStartTime,
          dayEndTime: session.dayEndTime ?? null,
        })),
        // [lat, lng, epochMs] for playback; snapped path for drawing
        trail: points.map((p) => [
          round(p.latitude, 6),
          round(p.longitude, 6),
          p.capturedAt.getTime(),
        ]),
        snappedPath: snappedSegments.map((segment) => segment.path),
        roadSnapped: snappedSegments.some((segment) => segment.snapped),
        timeline,
        stats: {
          distanceKm: round(distanceKm, 2),
          workingMinutes: Math.round(workingMinutes),
          travelMinutes: Math.round(travelMinutes),
          visitMinutes: Math.round(visitMinutes),
          idleMinutes: Math.round(idleMinutes),
          offlineMinutes: Math.round(offlineMinutes),
          trackedMinutes: Math.round(tracking.trackedMinutes),
          // Offline time is reported on its own
          notTrackedMinutes: Math.round(
            Math.max(0, tracking.notTrackedMinutes - offlineMinutes),
          ),
          visits: visitEvents.length,
          productiveVisits: visitEvents.filter((v) => v.outcome === 'ORDER')
            .length,
          noSaleVisits: visitEvents.filter((v) => v.outcome === 'NO_SALE')
            .length,
          orderValue: round(
            visitEvents.reduce((sum, v) => sum + (v.orderValue ?? 0), 0),
          ),
          stops: stopEvents.length,
          maxSpeedKmh: round(maxSpeedKmh, 0),
          avgMovingSpeedKmh: round(avgMovingSpeedKmh, 0),
          points: points.length,
        },
      },
    };
  }

  /**
   * Drop inaccurate fixes, duplicates and physically impossible jumps, and hold
   * the position through GPS drift while standing still.
   */
  private clean(points: Point[]): Point[] {
    // Storage already applied the per-source limit; foreground fixes above
    // maxAccuracyM never reach here, background ones may (see location-drift).
    const accuracyLimit = Math.max(
      this.trackingSettings.current.maxAccuracyM,
      BACKGROUND_MIN_ACCURACY_LIMIT_M,
    );
    const valid: Point[] = [];
    for (const point of points) {
      if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude))
        continue;
      if (point.accuracy != null && point.accuracy > accuracyLimit) continue;
      const previous = valid[valid.length - 1];
      if (
        previous &&
        point.capturedAt.getTime() <= previous.capturedAt.getTime() &&
        distanceMeters(
          [previous.latitude, previous.longitude],
          [point.latitude, point.longitude],
        ) < 1
      )
        continue;
      valid.push(point);
    }
    // Spikes, impossible jumps, coarse network fixes, drift and jitter
    // (points stored before the write-time filter existed still have them).
    // Then out-and-back excursions (A, B, A, C, A …) that each single-step
    // check lets through: they added kilometres to a parked salesman.
    return cleanTrail(
      valid.map((point) => ({
        point,
        lat: point.latitude,
        lng: point.longitude,
        t: point.capturedAt.getTime(),
        acc: point.accuracy,
        spd: point.speed,
      })),
    ).map(({ point, lat, lng, acc }) => ({
      ...point,
      latitude: lat,
      longitude: lng,
      accuracy: acc ?? undefined,
    }));
  }

  /**
   * Minutes spent moving: an interval counts when the van covered real ground
   * (≥ 3 km/h, beyond GPS noise) or the phone reported driving speed. A long
   * gap (GPS off / no signal) counts only the time needed for its distance.
   */
  private movingMinutes(points: Point[]) {
    let seconds = 0;
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1];
      const b = points[i];
      const dt = (b.capturedAt.getTime() - a.capturedAt.getTime()) / 1000;
      if (dt <= 0) continue;
      const meters = distanceMeters(
        [a.latitude, a.longitude],
        [b.latitude, b.longitude],
      );
      // both fixes may be off by their accuracy: noise = sum of the two circles
      const noise = Math.max(20, (a.accuracy ?? 10) + (b.accuracy ?? 10));
      const moved = meters >= noise && meters / dt >= 0.8;
      const driving = (b.speed ?? 0) >= 1.5 && (a.speed ?? 0) >= 1.5;
      if (!moved && !driving) continue;
      seconds += Math.min(dt, Math.max(300, meters / 5));
    }
    return seconds / 60;
  }

  /**
   * Distance actually travelled: single-point spikes (A → far B → back near A)
   * are skipped, and while not moving, wander inside the GPS accuracy circle
   * does not add up to kilometres.
   */
  private travelKm(points: Point[]) {
    if (points.length < 2) return 0;
    const at = (p: Point): [number, number] => [p.latitude, p.longitude];
    const kept: Point[] = [points[0]];
    for (let i = 1; i < points.length; i += 1) {
      const a = kept[kept.length - 1];
      const b = points[i];
      const c = points[i + 1];
      if (c) {
        const ab = distanceMeters(at(a), at(b));
        const bc = distanceMeters(at(b), at(c));
        const ac = distanceMeters(at(a), at(c));
        if (ab > 50 && bc > 50 && ac < Math.min(ab, bc) * 0.5) continue;
      }
      kept.push(b);
    }
    let meters = 0;
    let anchor = kept[0];
    for (let i = 1; i < kept.length; i += 1) {
      const point = kept[i];
      const step = distanceMeters(at(anchor), at(point));
      const noise = Math.max(
        20,
        (anchor.accuracy ?? 10) + (point.accuracy ?? 10),
      );
      const moving = (point.speed ?? 0) >= 1.5;
      if (step < noise && !moving) continue;
      meters += step;
      anchor = point;
    }
    return meters / 1000;
  }

  /**
   * Places the user stayed within STOP_RADIUS_METERS for ≥ STOP_MIN_MINUTES.
   * A short excursion outside the radius that comes back (GPS spike) does not
   * end the stop, and stops at the same place split by a short gap are merged.
   */
  /**
   * Standing still stores no route points (only unstored "still here" pings),
   * so the last stop of the day has no departure point and would last 0 min
   * and vanish. It lasts until the phone was last heard from (running day),
   * or until the day end when the day was ended there (ended day).
   */
  /**
   * Standing still stores no route points (only unstored "still here" pings),
   * so the last stop of a session has no departure point and would last 0 min
   * and vanish. It lasts until the phone was last heard from (running day),
   * or until the day end when the day was ended there (ended session).
   */
  private async openStopUntil(
    employeeId: string,
    points: Point[],
    session: Record<string, any>,
    running: boolean,
  ): Promise<Date | null> {
    const lastPoint = points.at(-1);
    if (!lastPoint) return null;
    const lastAt = lastPoint.capturedAt.getTime();
    if (running) {
      const device = await this.mongo
        .getDb()
        .collection('user_device_status')
        .findOne(
          { userId: employeeId },
          { projection: { _id: 0, lastLocationAt: 1 } },
        )
        .catch(() => null);
      const seen = device?.lastLocationAt
        ? new Date(device.lastLocationAt)
        : null;
      return seen && seen.getTime() > lastAt && seen.getTime() <= Date.now()
        ? seen
        : null;
    }
    const dayEnd = session.dayEndTime ? new Date(session.dayEndTime) : null;
    if (
      !dayEnd ||
      dayEnd.getTime() <= lastAt ||
      dayEnd.getTime() - lastAt > STOP_DEPARTURE_MAX_GAP_MS
    )
      return null;
    // Ended somewhere else: the user left; that time is unknown.
    const endLocation = validLocation(session.dayEndLocation);
    if (
      endLocation &&
      distanceMeters(
        [lastPoint.latitude, lastPoint.longitude],
        [endLocation.latitude, endLocation.longitude],
      ) > this.trackingSettings.current.stopRadiusM
    )
      return null;
    return dayEnd;
  }

  /**
   * Time the location was known during the work sessions: between two points
   * at most TRACKED_MAX_GAP_MS apart, or inside a stop (standing still sends
   * only unstored "still here" pings). The rest is not tracked; gaps of
   * NOT_TRACKED_EVENT_MIN_MS or more are listed for the timeline.
   */
  private trackingCoverage(
    sessions: Record<string, any>[],
    points: Point[],
    stops: TimelineEvent[],
    dayEndBound: Date,
  ) {
    // A session left open (never ended) counts only until now, and never past
    // the end of the day being viewed.
    const now = Math.min(Date.now(), dayEndBound.getTime());
    const covered: [number, number][] = [];
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1].capturedAt.getTime();
      const b = points[i].capturedAt.getTime();
      if (b - a <= TRACKED_MAX_GAP_MS) covered.push([a, b]);
    }
    for (const stop of stops)
      if (stop.end)
        covered.push([
          new Date(stop.start).getTime(),
          new Date(stop.end).getTime(),
        ]);
    covered.sort((x, y) => x[0] - y[0]);
    const merged: [number, number][] = [];
    for (const [s, e] of covered) {
      const last = merged[merged.length - 1];
      if (last && s <= last[1]) last[1] = Math.max(last[1], e);
      else merged.push([s, e]);
    }

    let trackedMs = 0;
    let workMs = 0;
    const gaps: { start: Date; end: Date; minutes: number }[] = [];
    for (const session of sessions) {
      const start = new Date(session.dayStartTime).getTime();
      const end = session.dayEndTime
        ? Math.min(
            new Date(session.dayEndTime).getTime(),
            dayEndBound.getTime(),
          )
        : String(session.status).toUpperCase() === 'ACTIVE'
          ? now
          : start;
      if (!(end > start)) continue;
      workMs += end - start;
      let cursor = start;
      for (const [s, e] of merged) {
        if (e <= start || s >= end) continue;
        const from = Math.max(s, start);
        const to = Math.min(e, end);
        if (from > cursor && from - cursor >= NOT_TRACKED_EVENT_MIN_MS)
          gaps.push({
            start: new Date(cursor),
            end: new Date(from),
            minutes: (from - cursor) / 60_000,
          });
        trackedMs += Math.max(0, to - Math.max(from, cursor));
        cursor = Math.max(cursor, to);
      }
      if (end - cursor >= NOT_TRACKED_EVENT_MIN_MS)
        gaps.push({
          start: new Date(cursor),
          end: new Date(end),
          minutes: (end - cursor) / 60_000,
        });
    }
    return {
      trackedMinutes: trackedMs / 60_000,
      notTrackedMinutes: Math.max(0, workMs - trackedMs) / 60_000,
      gaps,
    };
  }

  private detectStops(points: Point[], openStopUntil: Date | null = null) {
    const settings = this.trackingSettings.current;
    const {
      stopRadiusM: STOP_RADIUS_METERS,
      stopMinMinutes: STOP_MIN_MINUTES,
    } = settings;
    const filterOn = settings.fluctuationFilterEnabled;
    const STOP_EXCURSION_MAX_POINTS = filterOn
      ? settings.stopExcursionMaxPoints
      : 0;
    const STOP_EXCURSION_MAX_MS = settings.stopExcursionMaxMinutes * 60_000;
    const STOP_MERGE_GAP_MS = filterOn
      ? settings.stopMergeGapMinutes * 60_000
      : -1;
    type Stop = {
      latitude: number;
      longitude: number;
      start: string;
      end: string;
      durationMinutes: number;
    };
    const inside = (anchor: Point, p: Point) =>
      distanceMeters(
        [anchor.latitude, anchor.longitude],
        [p.latitude, p.longitude],
      ) <= STOP_RADIUS_METERS;

    const stops: Stop[] = [];
    let i = 0;
    while (i < points.length) {
      const anchor = points[i];
      let sumLat = anchor.latitude;
      let sumLng = anchor.longitude;
      let count = 1;
      let lastIn = i;
      let j = i + 1;
      while (j < points.length) {
        if (inside(anchor, points[j])) {
          sumLat += points[j].latitude;
          sumLng += points[j].longitude;
          count += 1;
          lastIn = j;
          j += 1;
          continue;
        }
        // Outside: does the track come back within a short excursion?
        let k = j;
        while (
          k < points.length &&
          k - j < STOP_EXCURSION_MAX_POINTS &&
          points[k].capturedAt.getTime() -
            points[lastIn].capturedAt.getTime() <=
            STOP_EXCURSION_MAX_MS &&
          !inside(anchor, points[k])
        )
          k += 1;
        if (
          k < points.length &&
          k - j < STOP_EXCURSION_MAX_POINTS &&
          inside(anchor, points[k]) &&
          points[k].capturedAt.getTime() -
            points[lastIn].capturedAt.getTime() <=
            STOP_EXCURSION_MAX_MS
        ) {
          j = k; // skip the spike, keep the stop going
          continue;
        }
        break;
      }
      const last = points[lastIn];
      // Standing still saves almost no route points (only unsaved "still
      // here" pings), so the stop lasts until the first point outside it, the
      // moment the user left, not until the last saved point inside it. A
      // very long gap means tracking was off, so it is not counted as the stop.
      const departure = j < points.length ? points[j] : null;
      const leftAt =
        departure &&
        departure.capturedAt.getTime() - last.capturedAt.getTime() <=
          STOP_DEPARTURE_MAX_GAP_MS
          ? departure.capturedAt
          : !departure && openStopUntil && openStopUntil > last.capturedAt
            ? openStopUntil
            : last.capturedAt;
      const minutes = minutesBetween(anchor.capturedAt, leftAt);
      if (minutes >= STOP_MIN_MINUTES) {
        stops.push({
          latitude: sumLat / count,
          longitude: sumLng / count,
          start: anchor.capturedAt.toISOString(),
          end: leftAt.toISOString(),
          durationMinutes: minutes,
        });
        i = lastIn + 1;
      } else {
        i += 1;
      }
    }

    // Merge stops at the same place split by a short gap (fluctuation)
    const merged: Stop[] = [];
    for (const stop of stops) {
      const previous = merged[merged.length - 1];
      if (
        previous &&
        new Date(stop.start).getTime() - new Date(previous.end).getTime() <=
          STOP_MERGE_GAP_MS &&
        distanceMeters(
          [previous.latitude, previous.longitude],
          [stop.latitude, stop.longitude],
        ) <= STOP_RADIUS_METERS
      ) {
        const total = previous.durationMinutes + stop.durationMinutes || 1;
        previous.latitude =
          (previous.latitude * previous.durationMinutes +
            stop.latitude * stop.durationMinutes) /
          total;
        previous.longitude =
          (previous.longitude * previous.durationMinutes +
            stop.longitude * stop.durationMinutes) /
          total;
        previous.end = stop.end;
        previous.durationMinutes = minutesBetween(
          new Date(previous.start),
          new Date(previous.end),
        );
        continue;
      }
      merged.push({ ...stop });
    }
    return merged;
  }
}
