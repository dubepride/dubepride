/**
 * ============================================================================
 *  geo.ts — the geofence maths and site ranking
 * ============================================================================
 *
 *  Pure module: no React, no Expo, no I/O. Uses the exact same Haversine
 *  distance and radius comparison (`Math.round(distance) <= radiusMeters`) as
 *  the server (`src/lib/geo-punch.ts`), so resizing a geofence radius on the
 *  web app produces the exact same inside/outside boundary on the mobile app.
 */

import type { GeofenceConfig, GeoFenceSite, GeofenceShape, GeofenceVertex } from "./types";

/* ------------------------------------------------------------------ */
/* Task names                                                          */
/* ------------------------------------------------------------------ */

export const GEOFENCE_TASK = "biobridge-geofence";
export const DWELL_TASK = "biobridge-dwell";
export const REGION_PREFIX = "biobridge:";

/* ------------------------------------------------------------------ */
/* Timing + constants                                                  */
/* ------------------------------------------------------------------ */

export const DWELL_MS = 3 * 60 * 1000;
export const DWELL_MIN_SAMPLES = 2;
/**
 * While signed in the fix stream also feeds the Field Tracker. A relaxed fix
 * every 60 s keeps the map fresh (the bridge marks a phone stale after 5 min)
 * without the battery cost of the armed cadence.
 */
export const LOCATION_INTERVAL_RELAXED_MS = 60_000;
export const LOCATION_INTERVAL_ARMED_MS = 30_000;
/**
 * Zero metres: time-based fixes must continue while the phone is stationary.
 * A non-zero minimum distance lets some OEM power managers (notably Huawei)
 * suppress every update until the employee moves, which made the Field Tracker
 * look offline.
 */
export const LOCATION_DISTANCE_M = 0;
export const ACCURACY_SLACK_M = 0;
export const MIN_ANDROID_REGION_RADIUS_M = 100;

/* ------------------------------------------------------------------ */
/* Distance                                                            */
/* ------------------------------------------------------------------ */

const EARTH_RADIUS_M = 6_371_008.8;
const METRES_PER_DEG_LAT = 111_320;
const toRad = (deg: number): number => (deg * Math.PI) / 180;

/**
 * Great-circle distance in metres (Haversine) — identical to the bridge's
 * server-side formula.
 */
export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function isValidPolygonVertex(v: unknown): v is GeofenceVertex {
  if (!v || typeof v !== "object") return false;
  const pt = v as { latitude?: unknown; longitude?: unknown };
  return (
    isFiniteNumber(pt.latitude) &&
    isFiniteNumber(pt.longitude) &&
    pt.latitude >= -90 &&
    pt.latitude <= 90 &&
    pt.longitude >= -180 &&
    pt.longitude <= 180
  );
}

function hasValidPolygon(config: FenceLike | null | undefined): config is FenceLike & {
  geofencePolygon: readonly GeofenceVertex[];
} {
  return Boolean(
    config &&
      config.geofenceShape === "Polygon" &&
      Array.isArray(config.geofencePolygon) &&
      config.geofencePolygon.length >= 3 &&
      config.geofencePolygon.every(isValidPolygonVertex)
  );
}

function metresPerDegLngAt(latitude: number): number {
  return METRES_PER_DEG_LAT * Math.max(0.05, Math.cos(toRad(latitude)));
}

function polygonMeanCentroid(vertices: readonly GeofenceVertex[]): GeofenceVertex | null {
  if (vertices.length === 0) return null;
  let latSum = 0;
  let lngSum = 0;
  for (const v of vertices) {
    latSum += v.latitude;
    lngSum += v.longitude;
  }
  return { latitude: latSum / vertices.length, longitude: lngSum / vertices.length };
}

/** Distance in metres from a GPS fix to the nearest closed polygon wall edge. */
export function distanceToPolygonEdgeMeters(
  latitude: number,
  longitude: number,
  vertices: readonly GeofenceVertex[]
): number {
  const mean = polygonMeanCentroid(vertices);
  if (!mean || vertices.length < 2 || !isFiniteNumber(latitude) || !isFiniteNumber(longitude)) {
    return Number.POSITIVE_INFINITY;
  }
  const mPerDegLng = metresPerDegLngAt(mean.latitude);
  const toXY = (pt: GeofenceVertex) => ({
    x: (pt.longitude - mean.longitude) * mPerDegLng,
    y: (pt.latitude - mean.latitude) * METRES_PER_DEG_LAT,
  });
  const target = toXY({ latitude, longitude });
  const pts = vertices.map(toXY);
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq <= 1e-9 ? 0 : Math.max(0, Math.min(1, ((target.x - a.x) * dx + (target.y - a.y) * dy) / lenSq));
    const dist = Math.hypot(target.x - (a.x + t * dx), target.y - (a.y + t * dy));
    if (dist < bestDist) bestDist = dist;
  }
  return bestDist;
}

/** Ray-casting polygon containment matching src/lib/polygon-geofence.ts. */
export function isPointInPolygon(
  latitude: number,
  longitude: number,
  vertices: readonly GeofenceVertex[],
  boundaryToleranceMeters = 0.05
): boolean {
  if (
    vertices.length < 3 ||
    !isFiniteNumber(latitude) ||
    !isFiniteNumber(longitude) ||
    !vertices.every(isValidPolygonVertex)
  ) {
    return false;
  }
  if (distanceToPolygonEdgeMeters(latitude, longitude, vertices) <= boundaryToleranceMeters) {
    return true;
  }
  const mean = polygonMeanCentroid(vertices)!;
  const mPerDegLng = metresPerDegLngAt(mean.latitude);
  const toXY = (pt: GeofenceVertex) => ({
    x: (pt.longitude - mean.longitude) * mPerDegLng,
    y: (pt.latitude - mean.latitude) * METRES_PER_DEG_LAT,
  });
  const target = toXY({ latitude, longitude });
  const pts = vertices.map(toXY);
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x;
    const yi = pts[i].y;
    const xj = pts[j].x;
    const yj = pts[j].y;
    const intersects =
      (yi > target.y) !== (yj > target.y) &&
      target.x < ((xj - xi) * (target.y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export interface FenceLike {
  latitude: number | null;
  longitude: number | null;
  radiusMeters: number | null;
  geofenceShape?: GeofenceShape;
  geofencePolygon?: readonly GeofenceVertex[] | null;
}

/** True when the site has a usable polygon or circular centre + radius. */
export function hasFence(config: FenceLike | null | undefined): boolean {
  if (!config) return false;
  if (hasValidPolygon(config)) return true;
  return (
    isFiniteNumber(config.latitude) &&
    isFiniteNumber(config.longitude) &&
    isFiniteNumber(config.radiusMeters) &&
    config.radiusMeters > 0
  );
}

/** Metres from the fence centre, or null when the fence isn't configured. */
export function distanceToCentre(
  config: FenceLike | null | undefined,
  latitude: number,
  longitude: number
): number | null {
  if (!config || !isFiniteNumber(latitude) || !isFiniteNumber(longitude)) {
    return null;
  }
  if (isFiniteNumber(config.latitude) && isFiniteNumber(config.longitude)) {
    return haversineMeters(
      latitude,
      longitude,
      Number(config.latitude),
      Number(config.longitude)
    );
  }
  if (hasValidPolygon(config)) {
    const mean = polygonMeanCentroid(config.geofencePolygon);
    return mean ? haversineMeters(latitude, longitude, mean.latitude, mean.longitude) : null;
  }
  return null;
}

/**
 * Inside-or-not verdict matching the server (`src/lib/geo-punch.ts`)
 * for both Polygon (corner-pin pentagon) and Circle geofences.
 */
export function isInsideFence(
  config: FenceLike | null | undefined,
  latitude: number,
  longitude: number,
  _accuracyMeters?: number | null
): boolean {
  if (!config || !isFiniteNumber(latitude) || !isFiniteNumber(longitude)) return false;
  if (hasValidPolygon(config)) {
    return isPointInPolygon(latitude, longitude, config.geofencePolygon);
  }
  if (!hasFence(config)) return false;
  const distance = distanceToCentre(config, latitude, longitude);
  if (distance === null) return false;
  return Math.round(distance) <= Number(config.radiusMeters);
}

export function regionRadiusMeters(config: FenceLike): number {
  const configured = isFiniteNumber(config.radiusMeters) ? config.radiusMeters : 0;
  return Math.max(configured, MIN_ANDROID_REGION_RADIUS_M);
}

/* ------------------------------------------------------------------ */
/* Many sites — "clock in wherever you are"                            */
/* ------------------------------------------------------------------ */

export interface SiteMatch {
  site: GeoFenceSite;
  distanceMeters: number;
  withinGeofence: boolean;
}

function isUsableSite(site: GeoFenceSite | null | undefined): site is GeoFenceSite {
  return !!site && hasFence(site) && typeof site.branch === "string" && site.branch.length > 0;
}

/**
 * Rank every site for a fix (containing sites first, then nearest distance),
 * mirroring the server's `rankFences` logic for both Polygon and Circle fences.
 */
export function rankSites(
  sites: readonly GeoFenceSite[] | null | undefined,
  latitude: number,
  longitude: number,
  _accuracyMeters?: number | null
): SiteMatch[] {
  return (sites ?? [])
    .filter(isUsableSite)
    .map((site) => {
      const centerDistance = haversineMeters(latitude, longitude, site.latitude, site.longitude);
      if (hasValidPolygon(site)) {
        const withinGeofence = isPointInPolygon(latitude, longitude, site.geofencePolygon);
        const edgeDist = Math.round(
          distanceToPolygonEdgeMeters(latitude, longitude, site.geofencePolygon)
        );
        return {
          site,
          distanceMeters: withinGeofence ? Math.round(centerDistance) : edgeDist,
          withinGeofence,
        };
      }
      const distanceMeters = Math.round(centerDistance);
      return {
        site,
        distanceMeters,
        withinGeofence: distanceMeters <= site.radiusMeters,
      };
    })
    .sort(
      (a, b) =>
        Number(b.withinGeofence) - Number(a.withinGeofence) ||
        a.distanceMeters - b.distanceMeters ||
        a.site.branch.localeCompare(b.site.branch)
    );
}

/** The site whose fence contains the fix, or null when outside all of them. */
export function activeSite(
  sites: readonly GeoFenceSite[] | null | undefined,
  latitude: number,
  longitude: number,
  accuracyMeters?: number | null
): SiteMatch | null {
  return rankSites(sites, latitude, longitude, accuracyMeters).find((m) => m.withinGeofence) ?? null;
}

/** The closest site whether or not it contains the fix — the "nearest" readout. */
export function nearestSite(
  sites: readonly GeoFenceSite[] | null | undefined,
  latitude: number,
  longitude: number,
  accuracyMeters?: number | null
): SiteMatch | null {
  return rankSites(sites, latitude, longitude, accuracyMeters)[0] ?? null;
}

export function regionIdentifier(site: GeoFenceSite, employeeId: number): string {
  return `${REGION_PREFIX}${employeeId}:${site.branch}`;
}

export function branchFromRegionIdentifier(identifier: string | null | undefined): string | null {
  if (!identifier || !identifier.startsWith(REGION_PREFIX)) return null;
  const rest = identifier.slice(REGION_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator < 0) return null;
  const branch = rest.slice(separator + 1);
  return branch.length > 0 ? branch : null;
}

/**
 * The mobile-enabled sites a signed-in phone watches.
 */
export function sessionSites(session: {
  fences?: readonly GeoFenceSite[] | null;
  geofence?: GeofenceConfig | null;
} | null | undefined): GeoFenceSite[] {
  if (!session) return [];
  if (Array.isArray(session.fences)) {
    return session.fences.filter(isUsableSite);
  }

  const home = session.geofence;
  if (home && home.method !== "Biometric" && hasFence(home) && home.branch) {
    const mean = hasValidPolygon(home) ? polygonMeanCentroid(home.geofencePolygon) : null;
    const lat = isFiniteNumber(home.latitude) ? Number(home.latitude) : Number(mean?.latitude ?? 0);
    const lng = isFiniteNumber(home.longitude) ? Number(home.longitude) : Number(mean?.longitude ?? 0);
    const radius = isFiniteNumber(home.radiusMeters) && home.radiusMeters > 0 ? Number(home.radiusMeters) : 100;
    return [
      {
        id: -1,
        branch: home.branch,
        method: home.method,
        latitude: lat,
        longitude: lng,
        radiusMeters: radius,
        geofenceShape: home.geofenceShape,
        geofencePolygon: home.geofencePolygon ?? null,
      },
    ];
  }
  return [];
}

/* ------------------------------------------------------------------ */
/* Formatting (UI)                                                     */
/* ------------------------------------------------------------------ */

/** "142 m" / "1.24 km" */
export function formatDistance(meters: number | null): string {
  if (meters === null || !Number.isFinite(meters)) return "—";
  const m = Math.round(meters);
  return m < 1000 ? `${m} m` : `${(m / 1000).toFixed(2)} km`;
}

export function formatDwellRemaining(
  enteredAt: number | null,
  now: number = Date.now()
): string | null {
  if (enteredAt === null) return null;
  const remaining = DWELL_MS - (now - enteredAt);
  if (remaining <= 0) return "0:00";
  const totalSeconds = Math.ceil(remaining / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  return `${minutes}:${String(totalSeconds % 60).padStart(2, "0")}`;
}
