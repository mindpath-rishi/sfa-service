/**
 * GPS fluctuation detection
 * -------------------------
 * A phone that is not really moving still reports positions that wander or
 * jump. Those "fluctuations" must not be stored as route points and must not
 * create travel legs or extra stops on the day timeline.
 *
 * Every new fix P is compared with the last accepted fix L (and, for spikes,
 * with the fix that follows it):
 *
 *  1. IMPOSSIBLE_SPEED  L→P implies > 160 km/h over > 300 m          → drop
 *  2. COARSE_JUMP       P is a Wi-Fi / cell fix (≥ 2× worse accuracy,
 *                       ≥ 50 m) that lands outside L but inside its own
 *                       error circle, device reports no speed           → drop
 *  3. DRIFT             jump fits inside either fix's accuracy circle
 *                       (≤ 200 m) and the device reports no speed       → hold (L's position)
 *  4. JITTER            < max(25 m, accL + accP) and no reported
 *                       speed: wander while standing still              → hold
 *  5. SPIKE (2-step)    P is far (> noise, ≥ 50 m) with no reported
 *                       speed → held as a *suspect*. When the next fix N
 *                       arrives back near L (and away from P) P was a
 *                       one-off spike                                   → drop P
 *                       otherwise P was a real move                     → accept P
 *
 * "Reported speed" = the device's own Doppler speed ≥ 1.4 m/s (≈ 5 km/h);
 * when the phone says it is moving we always trust the movement.
 */
import { isAccuracyDrift, isMoreAccurateFix } from './location-drift';

export type Fix = {
  lat: number;
  lng: number;
  /** epoch ms */
  t: number;
  acc?: number | null;
  spd?: number | null;
};

export type FluctuationReason =
  | 'IMPOSSIBLE_SPEED'
  | 'COARSE_JUMP'
  | 'DRIFT'
  | 'JITTER'
  | 'SPIKE_SUSPECT';

export type FixVerdict =
  | { action: 'accept' }
  | { action: 'hold'; reason: 'DRIFT' | 'JITTER' }
  | { action: 'drop'; reason: 'IMPOSSIBLE_SPEED' | 'COARSE_JUMP' }
  | { action: 'suspect'; reason: 'SPIKE_SUSPECT' };

/** Admin controlled (tracking settings → Fluctuation filter); these are the defaults. */
export type FluctuationParams = {
  ENABLED: boolean;
  MAX_SPEED_MPS: number;
  IMPOSSIBLE_MIN_METERS: number;
  MOVING_SPEED_MPS: number;
  JITTER_MIN_RADIUS_M: number;
  COARSE_MIN_ACCURACY_M: number;
  SPIKE_MIN_METERS: number;
  /** A suspect not followed by another fix within this time is accepted. */
  SUSPECT_TIMEOUT_MS: number;
};

export const DEFAULT_FLUCTUATION: Readonly<FluctuationParams> = {
  ENABLED: true,
  MAX_SPEED_MPS: 160 / 3.6,
  IMPOSSIBLE_MIN_METERS: 300,
  MOVING_SPEED_MPS: 1.4,
  JITTER_MIN_RADIUS_M: 25,
  COARSE_MIN_ACCURACY_M: 50,
  SPIKE_MIN_METERS: 50,
  SUSPECT_TIMEOUT_MS: 2 * 60_000,
};

export const FLUCTUATION: FluctuationParams = { ...DEFAULT_FLUCTUATION };

export const setFluctuationParams = (next: Partial<FluctuationParams>) => {
  Object.assign(FLUCTUATION, DEFAULT_FLUCTUATION, next);
};

const DEFAULT_ACC = 10;
/** Fixes this close count as the same parked position (no wander). */
const SAME_SPOT_METERS = 15;

export const fixDistance = (a: Fix, b: Fix) => {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 12_742_000 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};

/** Both fixes may be off by their accuracy: the jump that is still "noise". */
export const noiseRadius = (a: Fix, b: Fix) =>
  Math.max(
    FLUCTUATION.JITTER_MIN_RADIUS_M,
    Number(a.acc ?? DEFAULT_ACC) + Number(b.acc ?? DEFAULT_ACC),
  );

const reportsMoving = (fix: Fix) =>
  fix.spd != null && Number(fix.spd) >= FLUCTUATION.MOVING_SPEED_MPS;

/** Classifies P against the last accepted fix L. */
export function classifyFix(last: Fix, point: Fix): FixVerdict {
  const meters = fixDistance(last, point);
  const seconds = (point.t - last.t) / 1000;
  const moving = reportsMoving(point);

  // Filter switched off: only the original drift hold applies
  if (!FLUCTUATION.ENABLED) {
    return isAccuracyDrift(
      last.acc,
      { accuracy: point.acc, speed: point.spd },
      meters,
    )
      ? { action: 'hold', reason: 'DRIFT' }
      : { action: 'accept' };
  }

  // 1. physically impossible jump
  if (
    seconds > 0 &&
    meters > FLUCTUATION.IMPOSSIBLE_MIN_METERS &&
    meters / seconds > FLUCTUATION.MAX_SPEED_MPS
  ) {
    return { action: 'drop', reason: 'IMPOSSIBLE_SPEED' };
  }

  // A clearly better fix (GPS after a network guess) always replaces the old one
  if (isMoreAccurateFix(last.acc, point.acc)) return { action: 'accept' };

  // 2. rough network fix contradicting a good GPS fix
  const lastAcc = Number(last.acc ?? DEFAULT_ACC);
  const pointAcc = Number(point.acc ?? 0);
  if (
    !moving &&
    pointAcc >= FLUCTUATION.COARSE_MIN_ACCURACY_M &&
    pointAcc >= lastAcc * 2 &&
    meters > lastAcc &&
    meters <= pointAcc * 2
  ) {
    return { action: 'drop', reason: 'COARSE_JUMP' };
  }

  // 3. drift inside the accuracy circle
  if (
    isAccuracyDrift(last.acc, { accuracy: point.acc, speed: point.spd }, meters)
  )
    return { action: 'hold', reason: 'DRIFT' };

  // 4. jitter while standing still (a still phone hops instantly, so no speed test)
  if (!moving && meters < noiseRadius(last, point)) {
    return { action: 'hold', reason: 'JITTER' };
  }

  // 5. far jump with no reported movement: wait for the next fix to decide
  if (
    !moving &&
    meters >= Math.max(FLUCTUATION.SPIKE_MIN_METERS, noiseRadius(last, point))
  ) {
    return { action: 'suspect', reason: 'SPIKE_SUSPECT' };
  }

  return { action: 'accept' };
}

/**
 * Resolves a suspect P with the fix that followed it (N): P was a spike when
 * N is back near L and not near P.
 */
export function isSpike(last: Fix, suspect: Fix, next: Fix) {
  const awayFromSuspect =
    fixDistance(suspect, next) > noiseRadius(suspect, next);
  // Back at the very same spot: one far fix between two identical positions is
  // a stale/cached location, however long the gap (a real trip there and back
  // would have produced fixes along the way). Seen as a 660 m out-and-back
  // line drawn to a place passed half an hour earlier.
  if (
    awayFromSuspect &&
    fixDistance(last, next) <= SAME_SPOT_METERS &&
    !reportsMoving(suspect)
  )
    return true;
  if (next.t - suspect.t > FLUCTUATION.SUSPECT_TIMEOUT_MS) return false;
  const backHome = fixDistance(last, next) <= noiseRadius(last, next);
  return backHome && awayFromSuspect;
}

/**
 * Refines a held position from the raw fixes seen while standing still.
 *
 * A hold copies the last real fix, so without this the place is frozen at
 * the fix taken on arrival: typically on the road (clear sky, good accuracy)
 * just before walking indoors. Indoor fixes are less accurate, never beat it,
 * and are all held, so the user showed on the road for as long as they
 * stayed. After a few held fixes the place becomes their accuracy-weighted
 * centre (recent ones only), which converges on where the phone really is.
 */
export const HOLD_REFINE_MIN_SAMPLES = 3;
export const HOLD_REFINE_MAX_SAMPLES = 20;
export type HoldSample = { lat: number; lng: number; acc?: number | null };

export function refineHeldPosition(
  samples: HoldSample[],
): { lat: number; lng: number; acc?: number } | null {
  if (samples.length < HOLD_REFINE_MIN_SAMPLES) return null;
  const recent = samples.slice(-HOLD_REFINE_MAX_SAMPLES);
  let weightSum = 0;
  let lat = 0;
  let lng = 0;
  const accuracies: number[] = [];
  for (const sample of recent) {
    const acc = Number(sample.acc);
    const valid = Number.isFinite(acc) && acc > 0;
    if (valid) accuracies.push(acc);
    const weight = 1 / Math.max(valid ? acc : 20, 3) ** 2;
    weightSum += weight;
    lat += sample.lat * weight;
    lng += sample.lng * weight;
  }
  accuracies.sort((a, b) => a - b);
  const median = accuracies.length
    ? accuracies[Math.floor(accuracies.length / 2)]
    : undefined;
  return {
    lat: lat / weightSum,
    lng: lng / weightSum,
    ...(median != null && { acc: Math.round(median) }),
  };
}

/**
 * Batch version for stored / historical points: returns the fixes that are
 * real positions (fluctuations dropped, held fixes moved onto the held place).
 */
export function removeFluctuations<T extends Fix>(fixes: T[]): T[] {
  const out: T[] = [];
  let suspect: T | null = null;
  let holdSamples: HoldSample[] = [];
  for (const raw of fixes) {
    const point = { ...raw };
    let last = out[out.length - 1];
    if (!last) {
      out.push(point);
      continue;
    }
    if (suspect) {
      const s = suspect;
      suspect = null;
      if (!isSpike(last, s, point)) {
        out.push(s);
        last = s;
        holdSamples = []; // fixes held at the previous place
      }
    }
    const verdict = classifyFix(last, point);
    if (verdict.action === 'drop') continue;
    if (verdict.action === 'suspect') {
      suspect = point;
      continue;
    }
    if (verdict.action === 'hold') {
      holdSamples.push({ lat: point.lat, lng: point.lng, acc: point.acc });
      const refined = refineHeldPosition(holdSamples);
      point.lat = refined?.lat ?? last.lat;
      point.lng = refined?.lng ?? last.lng;
      point.acc = refined && refined.acc != null ? refined.acc : last.acc;
    } else {
      holdSamples = [];
    }
    out.push(point);
  }
  if (suspect) out.push(suspect);
  return out;
}

/** An excursion that returns this close to where it left is a fluctuation. */
export const EXCURSION_RETURN_METERS = 25;
/** ...when it lasts at most this long. */
export const EXCURSION_MAX_MS = 2 * 60_000;

/**
 * Removes out-and-back excursions while standing still: the phone leaves a
 * spot (one or several bad fixes, 30–200 m away) and within EXCURSION_MAX_MS
 * returns within EXCURSION_RETURN_METERS of it, with the device never
 * reporting movement on two consecutive fixes in between. Single-step checks
 * miss these when the bad fixes alternate (A, B, A, C, A …) or claim good
 * accuracy; they added kilometres and drawn "routes" to a parked salesman.
 * A real walk or drive there and back reports speed, or takes longer.
 */
export function removeExcursions<T extends Fix>(fixes: T[]): T[] {
  if (fixes.length < 3) return fixes;
  const out: T[] = [];
  let i = 0;
  while (i < fixes.length) {
    const home = fixes[i];
    out.push(home);
    let returnAt = -1;
    let left = false;
    let movingRun = 0;
    for (let j = i + 1; j < fixes.length; j += 1) {
      const fix = fixes[j];
      if (fix.t - home.t > EXCURSION_MAX_MS) break;
      movingRun = reportsMoving(fix) ? movingRun + 1 : 0;
      if (movingRun >= 2) break; // the device says it is really moving
      const meters = fixDistance(home, fix);
      if (meters > EXCURSION_RETURN_METERS) {
        left = true;
      } else if (left) {
        returnAt = j; // back home after leaving: keep looking for a later return
      }
    }
    // Skip everything between leaving and the last return; resume from it.
    i = returnAt > 0 ? returnAt : i + 1;
  }
  return out;
}

/** A jump away and back lasting at most this long can be a fluctuation... */
export const HOP_MAX_MS = 10 * 60_000;
/** ...when it stays within this distance. */
export const HOP_MAX_METERS = 500;
const PARKED_SILENCE_MS = 2 * 60_000;

/**
 * Removes longer runs of bad fixes: the phone jumps in one step to another
 * place (e.g. a wrong Wi-Fi / cell position), may report several fixes there,
 * and jumps back in one step, never reporting movement. A real walk or drive
 * leaves fixes on the way, or reports speed, and is kept.
 */
export function removeHops<T extends Fix>(fixes: T[]): T[] {
  if (!FLUCTUATION.ENABLED || fixes.length < 3) return fixes;
  const out: T[] = [];
  let i = 0;
  while (i < fixes.length) {
    const home = fixes[i];
    out.push(home);
    const before = fixes[i - 1];
    const first = fixes[i + 1];
    // Only a parked phone: seen here before, or silent here for a while
    const parked =
      first != null &&
      (first.t - home.t >= PARKED_SILENCE_MS ||
        (before != null &&
          fixDistance(before, home) <= EXCURSION_RETURN_METERS));
    let returnAt = -1;
    for (let j = i + 1; parked && j < fixes.length; j += 1) {
      const fix = fixes[j];
      if (fix.t - first.t > HOP_MAX_MS) break;
      const meters = fixDistance(home, fix);
      if (j > i + 1 && meters <= EXCURSION_RETURN_METERS) {
        returnAt = j;
        break;
      }
      const jumped =
        meters >=
        Math.max(FLUCTUATION.SPIKE_MIN_METERS, noiseRadius(home, fix));
      if (!jumped || meters > HOP_MAX_METERS || reportsMoving(fix)) break;
      // The wrong position is one place; a walk moves on
      if (fixDistance(first, fix) > noiseRadius(first, fix)) break;
    }
    i = returnAt > 0 ? returnAt : i + 1;
  }
  return out;
}

/** Every filter for a stored trail: what is left are real positions. */
export const cleanTrail = <T extends Fix>(fixes: T[]): T[] =>
  removeHops(removeExcursions(removeFluctuations(fixes)));
