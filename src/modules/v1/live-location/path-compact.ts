/**
 * Size reduction for the manager live-locations list: each session trail is
 * simplified (Douglas–Peucker) so the list payload stays small for a whole
 * day of tracking, and the "stationary since" time is derived from the full
 * trail before it is simplified.
 */

export type TrailPoint = {
  latitude: number;
  longitude: number;
  capturedAt?: Date | string | null;
};

const EARTH_RADIUS_M = 6_371_000;
const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

/** Great-circle distance in metres. */
export const haversineMeters = (a: TrailPoint, b: TrailPoint) => {
  const dLat = toRadians(b.latitude - a.latitude);
  const dLng = toRadians(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(a.latitude)) *
      Math.cos(toRadians(b.latitude)) *
      Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
};

/**
 * Distance in metres from `p` to segment a–b, on a local equirectangular
 * projection (accurate to well under a metre at city scale).
 */
const segmentDistanceMeters = (p: TrailPoint, a: TrailPoint, b: TrailPoint) => {
  const cosLat = Math.cos(toRadians(a.latitude));
  const x = (point: TrailPoint) =>
    toRadians(point.longitude - a.longitude) * cosLat * EARTH_RADIUS_M;
  const y = (point: TrailPoint) =>
    toRadians(point.latitude - a.latitude) * EARTH_RADIUS_M;
  const [px, py, bx, by] = [x(p), y(p), x(b), y(b)];
  const lengthSq = bx * bx + by * by;
  const t =
    lengthSq === 0
      ? 0
      : Math.max(0, Math.min(1, (px * bx + py * by) / lengthSq));
  return Math.hypot(px - t * bx, py - t * by);
};

/**
 * Douglas–Peucker simplification. Keeps the first and last point and every
 * point that deviates more than `toleranceMeters` from the simplified line.
 * Iterative (no recursion depth limit on long trails).
 */
export const simplifyTrail = <T extends TrailPoint>(
  points: T[],
  toleranceMeters = 10,
): T[] => {
  if (points.length <= 2) return points.slice();

  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];

  while (stack.length) {
    const [start, end] = stack.pop()!;
    let maxDistance = 0;
    let index = -1;
    for (let i = start + 1; i < end; i += 1) {
      const distance = segmentDistanceMeters(
        points[i],
        points[start],
        points[end],
      );
      if (distance > maxDistance) {
        maxDistance = distance;
        index = i;
      }
    }
    if (index !== -1 && maxDistance > toleranceMeters) {
      keep[index] = 1;
      stack.push([start, index], [index, end]);
    }
  }

  return points.filter((_, i) => keep[i] === 1);
};

/**
 * Time the user has been within `radiusMeters` of their latest point: the
 * capturedAt of the oldest point of that trailing run. Null when the latest
 * point is the only one in the radius (they are moving) or times are missing.
 */
export const stationarySince = (
  points: TrailPoint[],
  radiusMeters = 75,
): string | null => {
  const latest = points.at(-1);
  if (!latest?.capturedAt) return null;

  let since: TrailPoint | null = null;
  for (let i = points.length - 2; i >= 0; i -= 1) {
    if (haversineMeters(points[i], latest) > radiusMeters) break;
    if (points[i].capturedAt) since = points[i];
  }
  return since?.capturedAt ? new Date(since.capturedAt).toISOString() : null;
};
