/**
 * ============================================================================
 *  polygon-geofence.ts — Corner-Pin Polygon Geofence Math (Demo Sandbox)
 * ============================================================================
 *
 *  Pure, runtime-dependency-free geometry helpers for multi-corner geofences
 *  (5-corner pentagons by default, 4–8 corners supported for L-shaped or
 *  rectangular yards).
 *
 *  No React, no next/*, and no database imports so this module executes
 *  identically in the browser studio, Node unit tests, and future server
 *  checks. Currently used ONLY by the interactive Pentagon Lab demo in
 *  Settings → Branches; live mobile/tablet clocking remains on circular radii.
 */

export const DEFAULT_CORNER_COUNT = 5;
export const MIN_POLYGON_CORNERS = 4;
export const MAX_POLYGON_CORNERS = 8;
export const MIN_VALID_POLYGON_VERTICES = 3;

const EARTH_RADIUS_M = 6_371_008.8;
const METRES_PER_DEG_LAT = 111_320;
const EPSILON = 1e-9;

export interface GeoVertex {
  latitude: number;
  longitude: number;
}

export interface PolygonEdgeSegment {
  fromIndex: number;
  toIndex: number;
  lengthMeters: number;
}

export interface PolygonEvaluation {
  inside: boolean;
  onBoundary: boolean;
  nearestEdgeMeters: number;
  signedClearanceMeters: number;
  nearestEdgeIndex: number;
  perimeterMeters: number;
  edges: PolygonEdgeSegment[];
  areaSqMeters: number;
  centroid: GeoVertex;
  boundingRadiusMeters: number;
  selfIntersecting: boolean;
}

export interface CircleBaseline {
  latitude: number;
  longitude: number;
  radiusMeters: number;
}

export interface CircleVsPolygonComparison {
  point: GeoVertex;
  polygon: PolygonEvaluation;
  circle: {
    inside: boolean;
    distanceToCenterMeters: number;
    radiusMeters: number;
    areaSqMeters: number;
  } | null;
  areaDiffSqMeters: number | null;
  areaDeltaPct: number | null;
  verdictMatch: boolean | null;
}

interface PlanarPoint {
  x: number;
  y: number;
}

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function isValidVertex(vertex: unknown): vertex is GeoVertex {
  if (!vertex || typeof vertex !== "object") return false;
  const v = vertex as { latitude?: unknown; longitude?: unknown };
  const lat = Number(v.latitude);
  const lng = Number(v.longitude);
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function clampCornerCount(corners: number): number {
  if (!Number.isFinite(corners)) return DEFAULT_CORNER_COUNT;
  return Math.min(MAX_POLYGON_CORNERS, Math.max(MIN_POLYGON_CORNERS, Math.round(corners)));
}

/** Great-circle (WGS-84 sphere) distance between two coordinates in metres. */
export function localHaversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function metresPerDegLngAt(latitude: number): number {
  return METRES_PER_DEG_LAT * Math.max(0.05, Math.cos(toRadians(latitude)));
}

function toLocalMeters(point: GeoVertex, origin: GeoVertex): PlanarPoint {
  return {
    x: (point.longitude - origin.longitude) * metresPerDegLngAt(origin.latitude),
    y: (point.latitude - origin.latitude) * METRES_PER_DEG_LAT,
  };
}

function fromLocalMeters(x: number, y: number, origin: GeoVertex): GeoVertex {
  return {
    latitude: Number((origin.latitude + y / METRES_PER_DEG_LAT).toFixed(6)),
    longitude: Number((origin.longitude + x / metresPerDegLngAt(origin.latitude)).toFixed(6)),
  };
}

/** Arithmetic mean of vertices (always defined whenever at least one vertex is valid). */
export function vertexMeanCentroid(vertices: readonly GeoVertex[]): GeoVertex | null {
  if (vertices.length === 0) return null;
  let latSum = 0;
  let lngSum = 0;
  for (const v of vertices) {
    if (!isValidVertex(v)) return null;
    latSum += v.latitude;
    lngSum += v.longitude;
  }
  return {
    latitude: latSum / vertices.length,
    longitude: lngSum / vertices.length,
  };
}

/** Area-weighted geometric centroid (falls back to vertex mean for < 3 points or zero area). */
export function polygonCentroid(vertices: readonly GeoVertex[]): GeoVertex | null {
  const mean = vertexMeanCentroid(vertices);
  if (!mean || vertices.length < MIN_VALID_POLYGON_VERTICES) return mean;

  const pts = vertices.map((v) => toLocalMeters(v, mean));
  let signedArea2 = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const p0 = pts[i];
    const p1 = pts[(i + 1) % pts.length];
    const cross = p0.x * p1.y - p1.x * p0.y;
    signedArea2 += cross;
    cx += (p0.x + p1.x) * cross;
    cy += (p0.y + p1.y) * cross;
  }

  if (Math.abs(signedArea2) < 1e-4) return mean;
  return fromLocalMeters(cx / (3 * signedArea2), cy / (3 * signedArea2), mean);
}

/**
 * Generates an upright regular N-gon centred at (centerLat, centerLng).
 * Default is a 5-corner pentagon pointing North, or a cardinal square when sides=4.
 */
export function generateRegularPolygon(
  centerLat: number,
  centerLng: number,
  sides = DEFAULT_CORNER_COUNT,
  radiusMeters = 45
): GeoVertex[] {
  if (!isValidVertex({ latitude: centerLat, longitude: centerLng })) return [];
  const count = clampCornerCount(sides);
  const safeRadius = Number.isFinite(radiusMeters) && radiusMeters > 1 ? radiusMeters : 45;
  const origin: GeoVertex = { latitude: centerLat, longitude: centerLng };
  const startBearingDeg = count === 4 ? 45 : 0;

  const vertices: GeoVertex[] = [];
  for (let i = 0; i < count; i++) {
    const bearingRad = toRadians(startBearingDeg + (i * 360) / count);
    const x = safeRadius * Math.sin(bearingRad);
    const y = safeRadius * Math.cos(bearingRad);
    vertices.push(fromLocalMeters(x, y, origin));
  }
  return vertices;
}

/** Orders corner vertices clockwise around their centroid starting from North. */
export function sortVerticesClockwise(vertices: readonly GeoVertex[]): GeoVertex[] {
  const mean = vertexMeanCentroid(vertices);
  if (!mean || vertices.length <= 2) return vertices.map((v) => ({ ...v }));

  return vertices
    .map((v, idx) => {
      const p = toLocalMeters(v, mean);
      const bearing = (Math.atan2(p.x, p.y) + 2 * Math.PI) % (2 * Math.PI);
      const distSq = p.x * p.x + p.y * p.y;
      return { v: { latitude: v.latitude, longitude: v.longitude }, bearing, distSq, idx };
    })
    .sort((a, b) => a.bearing - b.bearing || a.distSq - b.distSq || a.idx - b.idx)
    .map((entry) => entry.v);
}

function orientation(a: PlanarPoint, b: PlanarPoint, c: PlanarPoint): number {
  const val = (b.y - a.y) * (c.x - b.x) - (b.x - a.x) * (c.y - b.y);
  if (Math.abs(val) < EPSILON) return 0;
  return val > 0 ? 1 : 2; // 1 = clockwise, 2 = counter-clockwise
}

function onSegment(a: PlanarPoint, b: PlanarPoint, c: PlanarPoint): boolean {
  return (
    c.x <= Math.max(a.x, b.x) + EPSILON &&
    c.x >= Math.min(a.x, b.x) - EPSILON &&
    c.y <= Math.max(a.y, b.y) + EPSILON &&
    c.y >= Math.min(a.y, b.y) - EPSILON
  );
}

function segmentsIntersect(
  a1: PlanarPoint,
  a2: PlanarPoint,
  b1: PlanarPoint,
  b2: PlanarPoint
): boolean {
  const o1 = orientation(a1, a2, b1);
  const o2 = orientation(a1, a2, b2);
  const o3 = orientation(b1, b2, a1);
  const o4 = orientation(b1, b2, a2);

  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(a1, a2, b1)) return true;
  if (o2 === 0 && onSegment(a1, a2, b2)) return true;
  if (o3 === 0 && onSegment(b1, b2, a1)) return true;
  if (o4 === 0 && onSegment(b1, b2, a2)) return true;
  return false;
}

/** True if any two non-adjacent edges of the closed polygon cross or overlap. */
export function hasSelfIntersection(vertices: readonly GeoVertex[]): boolean {
  if (vertices.length < 4) return false;
  const mean = vertexMeanCentroid(vertices);
  if (!mean) return false;

  const pts = vertices.map((v) => toLocalMeters(v, mean));
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const iNext = (i + 1) % n;
    for (let j = i + 1; j < n; j++) {
      const jNext = (j + 1) % n;
      // Adjacent edges always share a vertex — skip them.
      if (i === j || iNext === j || jNext === i) continue;
      if (segmentsIntersect(pts[i], pts[iNext], pts[j], pts[jNext])) return true;
    }
  }
  return false;
}

function planarPointToSegmentDistance(p: PlanarPoint, a: PlanarPoint, b: PlanarPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= EPSILON) {
    return Math.hypot(p.x - a.x, p.y - a.y);
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return Math.hypot(p.x - projX, p.y - projY);
}

/** Minimum distance in metres from a GPS point to the nearest closed polygon wall edge. */
export function distancePointToPolygonEdgeMeters(
  lat: number,
  lng: number,
  vertices: readonly GeoVertex[]
): { distanceMeters: number; edgeIndex: number } {
  const mean = vertexMeanCentroid(vertices);
  if (
    !mean ||
    vertices.length < 2 ||
    !isValidVertex({ latitude: lat, longitude: lng })
  ) {
    return { distanceMeters: Number.POSITIVE_INFINITY, edgeIndex: -1 };
  }

  const pts = vertices.map((v) => toLocalMeters(v, mean));
  const target = toLocalMeters({ latitude: lat, longitude: lng }, mean);

  let bestDist = Number.POSITIVE_INFINITY;
  let bestIdx = 0;
  for (let i = 0; i < pts.length; i++) {
    const dist = planarPointToSegmentDistance(target, pts[i], pts[(i + 1) % pts.length]);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return { distanceMeters: bestDist, edgeIndex: bestIdx };
}

/**
 * Ray-casting containment test with edge tolerance (points within 0.05 m of a
 * wall segment count as on-boundary / inside).
 */
export function isPointInPolygon(
  lat: number,
  lng: number,
  vertices: readonly GeoVertex[],
  boundaryToleranceMeters = 0.05
): boolean {
  if (
    vertices.length < MIN_VALID_POLYGON_VERTICES ||
    !isValidVertex({ latitude: lat, longitude: lng })
  ) {
    return false;
  }
  const mean = vertexMeanCentroid(vertices);
  if (!mean) return false;

  const { distanceMeters } = distancePointToPolygonEdgeMeters(lat, lng, vertices);
  if (distanceMeters <= boundaryToleranceMeters) return true;

  const pts = vertices.map((v) => toLocalMeters(v, mean));
  const target = toLocalMeters({ latitude: lat, longitude: lng }, mean);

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

/** Closed perimeter and per-edge lengths in metres. */
export function polygonPerimeterAndEdges(vertices: readonly GeoVertex[]): {
  perimeterMeters: number;
  edges: PolygonEdgeSegment[];
} {
  if (vertices.length < 2) return { perimeterMeters: 0, edges: [] };
  const edges: PolygonEdgeSegment[] = [];
  let perimeterMeters = 0;

  for (let i = 0; i < vertices.length; i++) {
    const next = (i + 1) % vertices.length;
    const a = vertices[i];
    const b = vertices[next];
    if (!isValidVertex(a) || !isValidVertex(b)) return { perimeterMeters: 0, edges: [] };
    const len = localHaversineMeters(a.latitude, a.longitude, b.latitude, b.longitude);
    perimeterMeters += len;
    edges.push({ fromIndex: i, toIndex: next, lengthMeters: len });
  }
  return { perimeterMeters, edges };
}

/** Polygon footprint area in m² (Shoelace formula on local tangent plane). */
export function polygonAreaSqMeters(vertices: readonly GeoVertex[]): number {
  if (vertices.length < MIN_VALID_POLYGON_VERTICES) return 0;
  const mean = vertexMeanCentroid(vertices);
  if (!mean) return 0;

  const pts = vertices.map((v) => toLocalMeters(v, mean));
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

/** Circular geofence area (π r²) in m². */
export function circleAreaSqMeters(radiusMeters: number | null | undefined): number {
  if (typeof radiusMeters !== "number" || !Number.isFinite(radiusMeters) || radiusMeters <= 0) {
    return 0;
  }
  return Math.PI * radiusMeters * radiusMeters;
}

/** Full geometry + containment evaluation of a GPS point against a polygon fence. */
export function evaluatePolygonFence(
  pointLat: number,
  pointLng: number,
  vertices: readonly GeoVertex[],
  boundaryToleranceMeters = 0.05
): PolygonEvaluation | null {
  if (
    vertices.length < MIN_VALID_POLYGON_VERTICES ||
    !isValidVertex({ latitude: pointLat, longitude: pointLng })
  ) {
    return null;
  }
  const centroid = polygonCentroid(vertices);
  if (!centroid) return null;

  const { distanceMeters, edgeIndex } = distancePointToPolygonEdgeMeters(
    pointLat,
    pointLng,
    vertices
  );
  const onBoundary = distanceMeters <= boundaryToleranceMeters;
  const inside = onBoundary || isPointInPolygon(pointLat, pointLng, vertices, boundaryToleranceMeters);
  const { perimeterMeters, edges } = polygonPerimeterAndEdges(vertices);
  const areaSqMeters = polygonAreaSqMeters(vertices);
  const selfIntersecting = hasSelfIntersection(vertices);

  let boundingRadiusMeters = 0;
  for (const v of vertices) {
    const d = localHaversineMeters(centroid.latitude, centroid.longitude, v.latitude, v.longitude);
    if (d > boundingRadiusMeters) boundingRadiusMeters = d;
  }

  return {
    inside,
    onBoundary,
    nearestEdgeMeters: distanceMeters,
    signedClearanceMeters: inside ? distanceMeters : -distanceMeters,
    nearestEdgeIndex: edgeIndex,
    perimeterMeters,
    edges,
    areaSqMeters,
    centroid,
    boundingRadiusMeters,
    selfIntersecting,
  };
}

/** Side-by-side comparison of the demo polygon fence vs an optional saved circle baseline. */
export function compareCircleVsPolygon({
  pointLat,
  pointLng,
  vertices,
  circle,
}: {
  pointLat: number;
  pointLng: number;
  vertices: readonly GeoVertex[];
  circle?: CircleBaseline | null;
}): CircleVsPolygonComparison | null {
  const polyEval = evaluatePolygonFence(pointLat, pointLng, vertices);
  if (!polyEval) return null;

  let circleEval: CircleVsPolygonComparison["circle"] = null;
  if (
    circle &&
    isValidVertex({ latitude: circle.latitude, longitude: circle.longitude }) &&
    Number.isFinite(circle.radiusMeters) &&
    circle.radiusMeters > 0
  ) {
    const distCenter = localHaversineMeters(
      pointLat,
      pointLng,
      circle.latitude,
      circle.longitude
    );
    circleEval = {
      inside: distCenter <= circle.radiusMeters,
      distanceToCenterMeters: distCenter,
      radiusMeters: circle.radiusMeters,
      areaSqMeters: circleAreaSqMeters(circle.radiusMeters),
    };
  }

  const areaDiffSqMeters = circleEval ? polyEval.areaSqMeters - circleEval.areaSqMeters : null;
  const areaDeltaPct =
    circleEval && circleEval.areaSqMeters > 0
      ? ((polyEval.areaSqMeters - circleEval.areaSqMeters) / circleEval.areaSqMeters) * 100
      : null;

  return {
    point: { latitude: pointLat, longitude: pointLng },
    polygon: polyEval,
    circle: circleEval,
    areaDiffSqMeters,
    areaDeltaPct,
    verdictMatch: circleEval ? polyEval.inside === circleEval.inside : null,
  };
}

/**
 * Parse a persisted JSON polygon string into validated, bounded vertices.
 * Returns null if missing, malformed, or fewer than MIN_VALID_POLYGON_VERTICES (3).
 */
export function parsePolygonJson(raw: string | null | undefined): GeoVertex[] | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return null;
    const vertices: GeoVertex[] = [];
    for (const item of parsed) {
      if (!isValidVertex(item)) return null;
      vertices.push({
        latitude: Number(Number(item.latitude).toFixed(6)),
        longitude: Number(Number(item.longitude).toFixed(6)),
      });
      if (vertices.length >= MAX_POLYGON_CORNERS) break;
    }
    return vertices.length >= MIN_VALID_POLYGON_VERTICES ? vertices : null;
  } catch {
    return null;
  }
}

/** Serialize validated corner vertices to compact JSON, or null if < 3 valid points. */
export function serializePolygonJson(
  vertices: readonly GeoVertex[] | null | undefined
): string | null {
  if (!Array.isArray(vertices) || vertices.length < MIN_VALID_POLYGON_VERTICES) return null;
  const out: GeoVertex[] = [];
  for (const v of vertices.slice(0, MAX_POLYGON_CORNERS)) {
    if (!isValidVertex(v)) return null;
    out.push({
      latitude: Number(Number(v.latitude).toFixed(6)),
      longitude: Number(Number(v.longitude).toFixed(6)),
    });
  }
  return out.length >= MIN_VALID_POLYGON_VERTICES ? JSON.stringify(out) : null;
}

/** Maximum vertex distance in metres from the polygon centroid (bounding radius). */
export function polygonBoundingRadiusMeters(vertices: readonly GeoVertex[]): number {
  if (vertices.length < MIN_VALID_POLYGON_VERTICES) return 0;
  const centroid = polygonCentroid(vertices);
  if (!centroid) return 0;
  let maxDist = 0;
  for (const v of vertices) {
    if (!isValidVertex(v)) continue;
    const d = localHaversineMeters(centroid.latitude, centroid.longitude, v.latitude, v.longitude);
    if (d > maxDist) maxDist = d;
  }
  return maxDist;
}
