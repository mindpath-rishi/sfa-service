/**
 * Road matching on our own OSRM server, with a persistent cache
 * --------------------------------------------------------------
 * Matches a work session's GPS trail to real roads (OSRM /match, using
 * OpenStreetMap roads), so the portal draws the path the van actually drove.
 * No tracking data leaves our servers. To keep the OSRM load low:
 *  - results are stored in MongoDB (`route_snap_cache`), one doc per session;
 *  - only points newer than the cached part are sent (incremental);
 *  - points closer than THIN_METERS are dropped before sending;
 *  - an active session is re-snapped at most every SNAP_REFRESH_MS
 *    (the newest raw points are appended unsnapped in between);
 *  - a finished session is snapped once and then always served from cache;
 *  - concurrent requests for the same session share one in-flight call.
 * Without OSRM_URL (e.g. http://osrm:5000) the cleaned raw path is returned;
 * see infra/maps for running OSRM.
 */
import { Injectable, Logger } from '@nestjs/common';
import { Collection } from 'mongodb';
import { MongoService } from 'src/core/database/mongo/mongo.service';
import { TrackingSettingsService } from './tracking-settings.service';

export type TrackPoint = {
  latitude: number;
  longitude: number;
  capturedAt: Date;
};
type LatLng = [number, number];

/** OSRM's default --max-matching-size is 100 */
const MAX_POINTS_PER_CALL = 100;
/** GPS search radius per point (m) when matching */
const MATCH_RADIUS_METERS = 25;
const OSRM_TIMEOUT_MS = 10_000;
const THIN_METERS = 25;
/** Do not let OSRM connect points this far apart (GPS gap / tunnel / app closed). */
const MAX_GAP_METERS = 1000;
/** Nor points this far apart in time: the route between them is unknown. */
const MAX_GAP_MS = 3 * 60 * 1000;
/** OSRM matchings below this confidence are guesses: keep the raw points. */
const MIN_MATCH_CONFIDENCE = 0.5;
/**
 * A matched line much longer than the GPS trace is a detour the user did not
 * drive (wrong side of a divided road, loop through a side street).
 */
const MAX_DETOUR_RATIO = 1.4;
const DETOUR_SLACK_METERS = 150;
/** Bump when matching rules change: older cached paths are re-snapped. */
const SNAP_VERSION = 5; // 5: input trail drops hops and wander during stops
const SNAP_REFRESH_MS = 2 * 60 * 1000;
/**
 * Stay = the user remained within this radius for at least STAY_MIN_MS.
 * Stays keep their real position (inside a shop / yard / building) instead of
 * being moved onto the nearest road, which showed users up to ~100 m away.
 */
const STAY_RADIUS_METERS = 40;
const STAY_MIN_MS = 2 * 60 * 1000;

/**
 * Collapses each stay to one point (its last, most refined fix) and returns
 * which points are stays. Points without times never form a stay.
 */
export const collapseStays = (coords: LatLng[], times?: number[]) => {
  const points: LatLng[] = [];
  const stays = new Set<LatLng>();
  let i = 0;
  while (i < coords.length) {
    let j = i + 1;
    while (
      j < coords.length &&
      distanceMeters(coords[i], coords[j]) <= STAY_RADIUS_METERS
    ) {
      j += 1;
    }
    const span =
      times && Number.isFinite(times[i]) && Number.isFinite(times[j - 1])
        ? times[j - 1] - times[i]
        : 0;
    if (j - i >= 2 && span >= STAY_MIN_MS) {
      const stay = coords[j - 1];
      points.push(stay);
      stays.add(stay);
      i = j;
    } else {
      points.push(coords[i]);
      i += 1;
    }
  }
  return { points, stays };
};

type CacheDoc = {
  key: string;
  path: LatLng[];
  lastRawAt: Date;
  lastRawPoint: LatLng;
  complete: boolean;
  apiCalls: number;
  updatedAt: Date;
  version?: number;
};

export const distanceMeters = ([lat1, lng1]: LatLng, [lat2, lng2]: LatLng) => {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

export const pathLengthMeters = (path: LatLng[]) => {
  let total = 0;
  for (let i = 1; i < path.length; i += 1)
    total += distanceMeters(path[i - 1], path[i]);
  return total;
};

/** True when a matched line strays well beyond the GPS trace it came from. */
export const isDetour = (matched: LatLng[], trace: LatLng[]) =>
  pathLengthMeters(matched) >
  pathLengthMeters(trace) * MAX_DETOUR_RATIO + DETOUR_SLACK_METERS;

/** Spur: the matched line leaves a spot and comes back to within this. */
const SPUR_RETURN_METERS = 20;
/** Only out-and-back stretches longer than this count as a spur. */
const SPUR_MIN_LENGTH_METERS = 60;
/** The spur is real if a GPS fix came this close to its far end. */
const SPUR_VISITED_METERS = 35;
/** How far ahead (geometry points) to look for the line's return. */
const SPUR_LOOKAHEAD_POINTS = 300;

/**
 * Removes out-and-back spurs the van never drove: when a GPS fix lands a few
 * metres behind the previous one, map matching draws a U-turn (on to the next
 * turning point and back). A spur is kept only if the GPS trace actually
 * reached its far end.
 */
export const removeSpurs = (matched: LatLng[], trace: LatLng[]): LatLng[] => {
  const result: LatLng[] = [];
  let i = 0;
  while (i < matched.length) {
    result.push(matched[i]);
    let skipTo = -1;
    const limit = Math.min(matched.length - 1, i + SPUR_LOOKAHEAD_POINTS);
    // Farthest return to (near) this point, so nested spurs go in one step
    for (let j = limit; j > i + 1; j -= 1) {
      if (distanceMeters(matched[i], matched[j]) > SPUR_RETURN_METERS) continue;
      const loop = matched.slice(i, j + 1);
      if (pathLengthMeters(loop) < SPUR_MIN_LENGTH_METERS) break;
      // Far end of the excursion
      let far = matched[i];
      let farDistance = 0;
      for (const point of loop) {
        const d = distanceMeters(matched[i], point);
        if (d > farDistance) {
          farDistance = d;
          far = point;
        }
      }
      const visited = trace.some(
        (fix) => distanceMeters(fix, far) <= SPUR_VISITED_METERS,
      );
      if (!visited) skipTo = j;
      break;
    }
    i = skipTo > 0 ? skipTo + 1 : i + 1;
  }
  return result;
};

@Injectable()
export class RoadSnapService {
  private readonly logger = new Logger(RoadSnapService.name);
  private readonly cache: Collection<CacheDoc>;
  private readonly inFlight = new Map<
    string,
    Promise<{ path: LatLng[]; snapped: boolean }>
  >();
  private indexed = false;

  constructor(
    mongo: MongoService,
    private readonly trackingSettings: TrackingSettingsService,
  ) {
    this.cache = mongo.getDb().collection<CacheDoc>('route_snap_cache');
  }

  private get osrmUrl() {
    return (process.env.OSRM_URL || '').replace(/\/+$/, '');
  }

  /** Snapped path for a session's points (sorted by time). */
  snap(key: string, points: TrackPoint[], sessionFinished: boolean) {
    if (points.length < 2) {
      return Promise.resolve({
        path: points.map((p) => [p.latitude, p.longitude] as LatLng),
        snapped: false,
      });
    }
    const running = this.inFlight.get(key);
    if (running) return running;
    const job = this.snapInternal(key, points, sessionFinished).finally(() =>
      this.inFlight.delete(key),
    );
    this.inFlight.set(key, job);
    return job;
  }

  private async snapInternal(
    key: string,
    points: TrackPoint[],
    finished: boolean,
  ) {
    const raw = (list: TrackPoint[]) =>
      list.map((p) => [p.latitude, p.longitude] as LatLng);
    if (!this.osrmUrl || !this.trackingSettings.current.roadSnapEnabled) {
      return { path: raw(points), snapped: false };
    }

    if (!this.indexed) {
      this.indexed = true;
      void this.cache
        .createIndex({ key: 1 }, { unique: true })
        .catch(() => undefined);
    }

    const found = await this.cache.findOne({ key });
    const cached = found?.version === SNAP_VERSION ? found : null;

    if (cached) {
      const cachedUntil = new Date(cached.lastRawAt).getTime();
      const tail = points.filter((p) => p.capturedAt.getTime() > cachedUntil);
      // Fully cached (or session finished and cache complete): no API call.
      if (!tail.length || cached.complete) {
        return { path: cached.path, snapped: true };
      }
      // Active session snapped recently: serve cache + raw tail, no API call.
      if (
        !finished &&
        Date.now() - new Date(cached.updatedAt).getTime() < SNAP_REFRESH_MS
      ) {
        return { path: [...cached.path, ...raw(tail)], snapped: true };
      }
      const fresh = await this.snapPoints(
        [cached.lastRawPoint, ...raw(tail)],
        [
          new Date(cached.lastRawAt).getTime(),
          ...tail.map((p) => p.capturedAt.getTime()),
        ],
      );
      if (!fresh)
        return { path: [...cached.path, ...raw(tail)], snapped: true };
      const path = [...cached.path, ...fresh.path.slice(1)];
      await this.save(
        key,
        path,
        tail[tail.length - 1],
        finished,
        (cached.apiCalls || 0) + fresh.calls,
      );
      return { path, snapped: true };
    }

    const fresh = await this.snapPoints(
      raw(points),
      points.map((p) => p.capturedAt.getTime()),
    );
    if (!fresh) return { path: raw(points), snapped: false };
    await this.save(
      key,
      fresh.path,
      points[points.length - 1],
      finished,
      fresh.calls,
    );
    return { path: fresh.path, snapped: true };
  }

  private async save(
    key: string,
    path: LatLng[],
    last: TrackPoint,
    complete: boolean,
    apiCalls: number,
  ) {
    await this.cache.updateOne(
      { key },
      {
        $set: {
          key,
          path,
          lastRawAt: last.capturedAt,
          lastRawPoint: [last.latitude, last.longitude],
          complete,
          apiCalls,
          updatedAt: new Date(),
          version: SNAP_VERSION,
        },
      },
      { upsert: true },
    );
  }

  /**
   * Thin, split at gaps, snap in chunks of 100. Null when the API fails or
   * nothing matched a road (e.g. points outside the loaded OSRM region), so the
   * raw path is neither cached nor reported as road matched.
   */
  private async snapPoints(
    rawCoords: LatLng[],
    times?: number[],
  ): Promise<{ path: LatLng[]; calls: number } | null> {
    const { points: coords, stays } = collapseStays(rawCoords, times);
    const timeOf = new Map<LatLng, number>();
    rawCoords.forEach((point, index) => {
      if (times && Number.isFinite(times[index]))
        timeOf.set(point, times[index]);
    });
    const timeGap = (a: LatLng, b: LatLng) => {
      const ta = timeOf.get(a);
      const tb = timeOf.get(b);
      return ta != null && tb != null ? tb - ta : 0;
    };
    const thinned: LatLng[] = [];
    for (const point of coords) {
      const previous = thinned[thinned.length - 1];
      if (
        !previous ||
        stays.has(point) ||
        distanceMeters(previous, point) >= THIN_METERS
      )
        thinned.push(point);
    }
    const last = coords[coords.length - 1];
    if (thinned[thinned.length - 1] !== last) thinned.push(last);

    // Segments without big gaps; gaps are drawn as straight jumps.
    const segments: LatLng[][] = [[]];
    for (const point of thinned) {
      const current = segments[segments.length - 1];
      const previous = current[current.length - 1];
      if (
        previous &&
        (distanceMeters(previous, point) > MAX_GAP_METERS ||
          timeGap(previous, point) > MAX_GAP_MS)
      )
        segments.push([point]);
      else current.push(point);
      // A stay ends one matched segment and starts the next, so OSRM never
      // moves it onto the road
      if (stays.has(point) && segments[segments.length - 1].length > 1)
        segments.push([point]);
    }

    const path: LatLng[] = [];
    let calls = 0;
    let matchedCalls = 0;
    try {
      for (const segment of segments) {
        if (segment.length < 2) {
          path.push(...segment);
          continue;
        }
        for (
          let start = 0;
          start < segment.length - 1;
          start += MAX_POINTS_PER_CALL - 1
        ) {
          const chunk = segment.slice(start, start + MAX_POINTS_PER_CALL);
          const snapped = await this.callRoads(
            chunk,
            chunk.map((point) => timeOf.get(point)),
          );
          calls += 1;
          if (snapped.matched) matchedCalls += 1;
          const first = chunk[0];
          const lastOfChunk = chunk[chunk.length - 1];
          // Stays keep their real position; the road line leads to / from them
          if (snapped.matched && stays.has(first)) {
            if (path[path.length - 1] !== first) path.push(first);
            path.push(...snapped.path);
          } else {
            path.push(...(path.length ? snapped.path.slice(1) : snapped.path));
          }
          if (snapped.matched && stays.has(lastOfChunk)) path.push(lastOfChunk);
        }
      }
      if (calls > 0 && matchedCalls === 0) {
        this.logger.warn(
          `Road snapping matched no roads for ${calls} chunk(s); is the OSRM region right for these points?`,
        );
        return null;
      }
      return { path, calls };
    } catch (error) {
      this.logger.warn(`Road snapping failed: ${(error as Error).message}`);
      return null;
    }
  }

  /** OSRM map matching of one chunk; unmatched stretches keep the raw points. */
  private async callRoads(
    chunk: LatLng[],
    times: (number | undefined)[],
  ): Promise<{ path: LatLng[]; matched: boolean }> {
    const coordinates = chunk
      .map(([lat, lng]) => `${lng.toFixed(6)},${lat.toFixed(6)}`)
      .join(';');
    const radiuses = chunk.map(() => MATCH_RADIUS_METERS).join(';');
    // Timestamps let OSRM reject routes the van could not have driven in time
    // (seconds, strictly increasing).
    const stamps: number[] = [];
    for (const time of times) {
      if (time == null) break;
      const seconds = Math.floor(time / 1000);
      stamps.push(
        stamps.length
          ? Math.max(seconds, stamps[stamps.length - 1] + 1)
          : seconds,
      );
    }
    const timestamps =
      stamps.length === chunk.length ? `&timestamps=${stamps.join(';')}` : '';
    const url = `${this.osrmUrl}/match/v1/driving/${coordinates}?overview=full&geometries=geojson&gaps=split&tidy=true&radiuses=${radiuses}${timestamps}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OSRM_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal: controller.signal });
      const body = (await response.json().catch(() => ({}))) as {
        code?: string;
        matchings?: {
          confidence?: number;
          geometry?: { coordinates?: [number, number][] };
        }[];
      };
      // NoMatch / NoSegment: nothing matched here, keep the raw points
      if (body.code && body.code !== 'Ok')
        return { path: chunk, matched: false };
      if (!response.ok) throw new Error(`OSRM ${response.status}`);
      const matchings = body.matchings ?? [];
      // A guessed or detouring match draws roads the user never took
      if (
        matchings.some(
          (matching) => (matching.confidence ?? 0) < MIN_MATCH_CONFIDENCE,
        )
      )
        return { path: chunk, matched: false };
      const matched = removeSpurs(
        matchings.flatMap((matching) =>
          (matching.geometry?.coordinates ?? []).map(
            ([lng, lat]) => [lat, lng] as LatLng,
          ),
        ),
        chunk,
      );
      if (isDetour(matched, chunk)) return { path: chunk, matched: false };
      return matched.length > 1
        ? { path: matched, matched: true }
        : { path: chunk, matched: false };
    } finally {
      clearTimeout(timer);
    }
  }
}
