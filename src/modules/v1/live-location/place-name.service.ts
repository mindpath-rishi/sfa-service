import { Injectable, Logger } from '@nestjs/common';
import type { Collection } from 'mongodb';

import { MongoService } from 'src/core/database/mongo/mongo.service';
import { distanceMeters } from './road-snap.service';

/**
 * Human-readable names for idle stops on the day route.
 *
 * 1. Nearest geo-tagged customer within NEAR_SHOP_METERS ("Near <shop>").
 * 2. Otherwise a reverse-geocoded address from your own geocoder
 *    (GEOCODER_URL, a Nominatim server, e.g. http://nominatim:8080), cached
 *    per ~10 m cell so each place is looked up once.
 * 3. Otherwise nothing (the portal falls back to coordinates).
 *
 * Coordinates are sent only to GEOCODER_URL, never to a third party.
 */
const NEAR_SHOP_METERS = 150;
const DEGREE_BOX = 0.002; // ≈ 220 m search box around a stop
const GEOCODE_TIMEOUT_MS = 3000;
const MAX_GEOCODES_PER_REQUEST = 15;

type CacheDoc = { _id: string; name: string | null; createdAt: Date };
type LatLng = { latitude: number; longitude: number };

@Injectable()
export class PlaceNameService {
  private readonly logger = new Logger(PlaceNameService.name);
  private readonly cache: Collection<CacheDoc>;

  constructor(private readonly mongo: MongoService) {
    this.cache = mongo.getDb().collection<CacheDoc>('place_name_cache');
  }

  private get geocoderUrl() {
    return (process.env.GEOCODER_URL || '').replace(/\/+$/, '');
  }

  /** Name per input point (same order); undefined when none is known. */
  async namesFor(points: LatLng[]): Promise<(string | undefined)[]> {
    if (!points.length) return [];
    const names: (string | undefined)[] = await this.nearestShops(points).catch(
      (error: Error) => {
        this.logger.warn(`Nearest shop lookup failed: ${error.message}`);
        return points.map(() => undefined);
      },
    );

    let lookups = 0;
    for (let i = 0; i < points.length; i++) {
      if (names[i] || !this.geocoderUrl) continue;
      if (lookups >= MAX_GEOCODES_PER_REQUEST) break;
      lookups += 1;
      names[i] = await this.reverseGeocode(points[i]);
    }
    return names;
  }

  private async nearestShops(points: LatLng[]) {
    const customers = await this.mongo
      .getDb()
      .collection('customer_master')
      .find(
        {
          $or: points.map((p) => ({
            'geoTag.lat': {
              $gte: p.latitude - DEGREE_BOX,
              $lte: p.latitude + DEGREE_BOX,
            },
            'geoTag.lng': {
              $gte: p.longitude - DEGREE_BOX,
              $lte: p.longitude + DEGREE_BOX,
            },
          })),
        },
        { projection: { _id: 0, name: 1, geoTag: 1 } },
      )
      .limit(500)
      .toArray();

    return points.map((p) => {
      let best: { name: string; meters: number } | undefined;
      for (const customer of customers) {
        const lat = Number(customer.geoTag?.lat);
        const lng = Number(customer.geoTag?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || !customer.name)
          continue;
        const meters = distanceMeters([p.latitude, p.longitude], [lat, lng]);
        if (meters <= NEAR_SHOP_METERS && (!best || meters < best.meters)) {
          best = { name: String(customer.name), meters };
        }
      }
      return best ? `Near ${best.name}` : undefined;
    });
  }

  private async reverseGeocode(point: LatLng): Promise<string | undefined> {
    const key = `${point.latitude.toFixed(4)},${point.longitude.toFixed(4)}`;
    const cached = await this.cache.findOne({ _id: key }).catch(() => null);
    if (cached) return cached.name ?? undefined;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GEOCODE_TIMEOUT_MS);
    try {
      const url =
        `${this.geocoderUrl}/reverse?format=jsonv2&zoom=17&addressdetails=1` +
        `&lat=${point.latitude}&lon=${point.longitude}`;
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'sfa-service' },
      });
      if (!response.ok) return undefined;
      const body = (await response.json()) as {
        name?: string;
        display_name?: string;
        address?: Record<string, string>;
      };
      const a = body.address ?? {};
      const parts = [
        body.name || a.shop || a.amenity || a.building || a.road,
        a.suburb || a.neighbourhood || a.village || a.town || a.city,
      ].filter((part, index, all) => part && all.indexOf(part) === index);
      const name =
        parts.join(', ') ||
        body.display_name?.split(',').slice(0, 2).join(',') ||
        null;
      await this.cache
        .updateOne(
          { _id: key },
          { $set: { name, createdAt: new Date() } },
          { upsert: true },
        )
        .catch(() => undefined);
      return name ?? undefined;
    } catch {
      return undefined; // geocoder down: try again next time
    } finally {
      clearTimeout(timer);
    }
  }
}
