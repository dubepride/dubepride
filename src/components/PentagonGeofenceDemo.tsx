"use client";

/**
 * ============================================================================
 *  PentagonGeofenceDemo — Interactive Corner-Pin Geofence Lab (Demo Sandbox)
 * ============================================================================
 *
 *  Lets admins preview exact multi-corner boundaries (5-corner pentagon by
 *  default; 4–8 corners supported for rectangular or L-shaped compounds) over
 *  any real branch WITHOUT touching the database or live clocking enforcement.
 *
 *  • Draft boundaries persist strictly in browser `localStorage`.
 *  • Side-by-side simulator tests any GPS coordinate against BOTH the new
 *    polygon and the branch's saved circular radius.
 */

import { useMemo, useState, useSyncExternalStore } from "react";
import { zoomForRadius } from "@/lib/maps";
import {
  circleAreaSqMeters,
  clampCornerCount,
  compareCircleVsPolygon,
  DEFAULT_CORNER_COUNT,
  evaluatePolygonFence,
  generateRegularPolygon,
  hasSelfIntersection,
  isValidVertex,
  localHaversineMeters,
  MAX_POLYGON_CORNERS,
  MIN_POLYGON_CORNERS,
  MIN_VALID_POLYGON_VERTICES,
  polygonAreaSqMeters,
  polygonCentroid,
  polygonPerimeterAndEdges,
  sortVerticesClockwise,
  type CircleBaseline,
  type GeoVertex,
} from "@/lib/polygon-geofence";
import type { BranchDto } from "@/lib/types";
import MapCanvas, {
  type MapCircle,
  type MapMarker,
  type MapPolygon,
} from "./MapCanvas";
import { IconCheck, IconLocate, IconPlus } from "./icons";

export const PENTAGON_DEMO_STORAGE_KEY = "biobridge.pentagon_demo.v1";

const CORNER_COUNT_OPTIONS = [4, 5, 6, 7, 8] as const;
const FALLBACK_CENTER: GeoVertex = { latitude: -20.15, longitude: 28.58 };
const DEFAULT_SEED_RADIUS_M = 60;

export interface PentagonDraft {
  branchId: number;
  branchName: string;
  cornerCount: number;
  vertices: GeoVertex[];
  updatedAt: string;
}

export type PentagonDraftMap = Record<string, PentagonDraft>;

/* ================================================================== */
/* Shared browser localStorage store (zero useEffect setState)         */
/* ================================================================== */

const EMPTY_DRAFTS: PentagonDraftMap = {};
const storeListeners = new Set<() => void>();
let cachedRawJson: string | null | undefined;
let cachedDraftMap: PentagonDraftMap = EMPTY_DRAFTS;
let storageEventBound = false;

function sanitizeDraftMap(raw: string | null): PentagonDraftMap {
  if (!raw) return EMPTY_DRAFTS;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return EMPTY_DRAFTS;
    const out: PentagonDraftMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Partial<PentagonDraft>;
      const branchId = Number(entry.branchId ?? key);
      if (!Number.isInteger(branchId) || branchId <= 0) continue;
      const rawVertices = Array.isArray(entry.vertices) ? entry.vertices : [];
      const vertices = rawVertices
        .filter((v): v is GeoVertex => isValidVertex(v))
        .slice(0, MAX_POLYGON_CORNERS)
        .map((v) => ({
          latitude: Number(Number(v.latitude).toFixed(6)),
          longitude: Number(Number(v.longitude).toFixed(6)),
        }));
      out[String(branchId)] = {
        branchId,
        branchName: typeof entry.branchName === "string" ? entry.branchName : `Branch ${branchId}`,
        cornerCount: clampCornerCount(Number(entry.cornerCount ?? DEFAULT_CORNER_COUNT)),
        vertices,
        updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
      };
    }
    return out;
  } catch {
    return EMPTY_DRAFTS;
  }
}

function getPentagonDraftsSnapshot(): PentagonDraftMap {
  if (typeof window === "undefined") return EMPTY_DRAFTS;
  try {
    const raw = window.localStorage.getItem(PENTAGON_DEMO_STORAGE_KEY);
    if (raw === cachedRawJson) return cachedDraftMap;
    cachedRawJson = raw;
    cachedDraftMap = sanitizeDraftMap(raw);
    return cachedDraftMap;
  } catch {
    return EMPTY_DRAFTS;
  }
}

function getPentagonDraftsServerSnapshot(): PentagonDraftMap {
  return EMPTY_DRAFTS;
}

function notifyDraftListeners() {
  for (const listener of storeListeners) listener();
}

function handleWindowStorage(e: StorageEvent) {
  if (e.key === null || e.key === PENTAGON_DEMO_STORAGE_KEY) {
    cachedRawJson = undefined;
    notifyDraftListeners();
  }
}

function subscribePentagonDrafts(listener: () => void): () => void {
  storeListeners.add(listener);
  if (typeof window !== "undefined" && !storageEventBound) {
    window.addEventListener("storage", handleWindowStorage);
    storageEventBound = true;
  }
  return () => {
    storeListeners.delete(listener);
    if (typeof window !== "undefined" && storeListeners.size === 0 && storageEventBound) {
      window.removeEventListener("storage", handleWindowStorage);
      storageEventBound = false;
    }
  };
}

function commitDraftMap(next: PentagonDraftMap) {
  cachedDraftMap = next;
  if (typeof window !== "undefined") {
    try {
      const json = JSON.stringify(next);
      cachedRawJson = json;
      window.localStorage.setItem(PENTAGON_DEMO_STORAGE_KEY, json);
    } catch {
      // Ignore storage quota / private mode failures in demo sandbox.
    }
  }
  notifyDraftListeners();
}

function saveBranchDraft(draft: PentagonDraft) {
  const current = getPentagonDraftsSnapshot();
  commitDraftMap({
    ...current,
    [String(draft.branchId)]: draft,
  });
}

function deleteBranchDraft(branchId: number) {
  const current = getPentagonDraftsSnapshot();
  const key = String(branchId);
  if (!(key in current)) return;
  const copy = { ...current };
  delete copy[key];
  commitDraftMap(copy);
}

/** Reactive subscription to browser-local Pentagon geofence drafts. */
export function usePentagonDrafts(): PentagonDraftMap {
  return useSyncExternalStore(
    subscribePentagonDrafts,
    getPentagonDraftsSnapshot,
    getPentagonDraftsServerSnapshot
  );
}

/* ================================================================== */
/* Formatting helpers                                                  */
/* ================================================================== */

function roundCoord(value: number): number {
  return Number(value.toFixed(6));
}

function formatArea(sqMeters: number): string {
  if (!Number.isFinite(sqMeters) || sqMeters <= 0) return "—";
  if (sqMeters >= 10_000) return `${(sqMeters / 10_000).toFixed(2)} ha (${Math.round(sqMeters).toLocaleString()} m²)`;
  return `${Math.round(sqMeters).toLocaleString()} m²`;
}

function geoErrorCopy(err: GeolocationPositionError): string {
  switch (err.code) {
    case err.PERMISSION_DENIED:
      return "Location permission was denied. Click anywhere on the map to place the simulated worker pin instead.";
    case err.POSITION_UNAVAILABLE:
      return "GPS fix unavailable right now — drop or drag pin W manually on the map.";
    case err.TIMEOUT:
      return "GPS lookup timed out — drop or drag pin W manually on the map.";
    default:
      return "Could not read device location.";
  }
}

/* ================================================================== */
/* Component                                                           */
/* ================================================================== */

export interface PentagonGeofenceDemoProps {
  branches: BranchDto[];
  selectedBranchId: number | null;
  onSelectBranchId: (branchId: number) => void;
  onClose?: () => void;
}

export default function PentagonGeofenceDemo({
  branches,
  selectedBranchId,
  onSelectBranchId,
  onClose,
}: PentagonGeofenceDemoProps) {
  const drafts = usePentagonDrafts();

  const [interactionMode, setInteractionMode] = useState<"place" | "simulate">("place");
  const [showLiveCircle, setShowLiveCircle] = useState(true);
  const [targetCornersByBranch, setTargetCornersByBranch] = useState<Record<number, number>>({});
  const [testPointsByBranch, setTestPointsByBranch] = useState<Record<number, GeoVertex | null>>({});
  const [focus, setFocus] = useState<{ latitude: number; longitude: number; zoom?: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [geoNotice, setGeoNotice] = useState<string | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);

  // Pick active branch: explicit prop → first branch with coords → first branch.
  const activeBranch = useMemo(() => {
    if (branches.length === 0) return null;
    if (selectedBranchId !== null) {
      const match = branches.find((b) => b.id === selectedBranchId);
      if (match) return match;
    }
    return (
      branches.find(
        (b) =>
          b.latitude !== null &&
          b.longitude !== null &&
          isValidVertex({ latitude: b.latitude, longitude: b.longitude })
      ) ?? branches[0]
    );
  }, [branches, selectedBranchId]);

  const savedDraft = activeBranch ? drafts[String(activeBranch.id)] : undefined;

  const targetCorners = useMemo(() => {
    if (activeBranch && targetCornersByBranch[activeBranch.id] !== undefined) {
      return clampCornerCount(targetCornersByBranch[activeBranch.id]);
    }
    if (savedDraft) return clampCornerCount(savedDraft.cornerCount);
    return DEFAULT_CORNER_COUNT;
  }, [activeBranch, targetCornersByBranch, savedDraft]);

  const vertices: GeoVertex[] = useMemo(() => savedDraft?.vertices ?? [], [savedDraft]);
  const testPoint: GeoVertex | null = activeBranch ? (testPointsByBranch[activeBranch.id] ?? null) : null;

  const branchHasCoords = Boolean(
    activeBranch &&
      activeBranch.latitude !== null &&
      activeBranch.longitude !== null &&
      isValidVertex({ latitude: activeBranch.latitude, longitude: activeBranch.longitude })
  );

  // Anchor the map centre solely to the branch's saved location (or fallback city
  // centre) so placing/dragging corner pins never yanks the user's pan or zoom.
  const branchCenter: GeoVertex = useMemo(() => {
    if (branchHasCoords && activeBranch) {
      return { latitude: activeBranch.latitude!, longitude: activeBranch.longitude! };
    }
    return FALLBACK_CENTER;
  }, [branchHasCoords, activeBranch]);

  const circleBaseline: CircleBaseline | null = useMemo(() => {
    if (
      !branchHasCoords ||
      !activeBranch ||
      activeBranch.geofenceRadiusMeters === null ||
      !Number.isFinite(activeBranch.geofenceRadiusMeters) ||
      activeBranch.geofenceRadiusMeters <= 0
    ) {
      return null;
    }
    return {
      latitude: activeBranch.latitude!,
      longitude: activeBranch.longitude!,
      radiusMeters: activeBranch.geofenceRadiusMeters,
    };
  }, [branchHasCoords, activeBranch]);

  const defaultZoom = useMemo(() => {
    if (!branchHasCoords) return 13;
    return zoomForRadius(circleBaseline?.radiusMeters ?? DEFAULT_SEED_RADIUS_M);
  }, [branchHasCoords, circleBaseline]);

  // Polygon geometry metrics even before a test point is dropped.
  const selfIntersecting = useMemo(() => hasSelfIntersection(vertices), [vertices]);
  const { perimeterMeters, edges } = useMemo(() => polygonPerimeterAndEdges(vertices), [vertices]);
  const areaSqMeters = useMemo(() => polygonAreaSqMeters(vertices), [vertices]);
  const centroid = useMemo(() => polygonCentroid(vertices), [vertices]);
  const boundingRadiusM = useMemo(() => {
    if (!centroid || vertices.length < MIN_VALID_POLYGON_VERTICES) return 0;
    let maxD = 0;
    for (const v of vertices) {
      const d = localHaversineMeters(centroid.latitude, centroid.longitude, v.latitude, v.longitude);
      if (d > maxD) maxD = d;
    }
    return maxD;
  }, [centroid, vertices]);

  const circleAreaM2 = circleAreaSqMeters(circleBaseline?.radiusMeters);
  const areaDiffPct = useMemo(() => {
    if (!circleBaseline || circleAreaM2 <= 0 || vertices.length < MIN_VALID_POLYGON_VERTICES || areaSqMeters <= 0) {
      return null;
    }
    return ((areaSqMeters - circleAreaM2) / circleAreaM2) * 100;
  }, [circleBaseline, circleAreaM2, vertices.length, areaSqMeters]);

  // Simulated GPS punch evaluation.
  const comparison = useMemo(() => {
    if (!testPoint || vertices.length < MIN_VALID_POLYGON_VERTICES) return null;
    return compareCircleVsPolygon({
      pointLat: testPoint.latitude,
      pointLng: testPoint.longitude,
      vertices,
      circle: circleBaseline,
    });
  }, [testPoint, vertices, circleBaseline]);

  const circleOnlyEval = useMemo(() => {
    if (!testPoint || !circleBaseline) return null;
    const distanceMeters = localHaversineMeters(
      testPoint.latitude,
      testPoint.longitude,
      circleBaseline.latitude,
      circleBaseline.longitude
    );
    return {
      inside: distanceMeters <= circleBaseline.radiusMeters,
      distanceMeters,
    };
  }, [testPoint, circleBaseline]);

  const boundaryEval = useMemo(() => {
    if (!testPoint || vertices.length < MIN_VALID_POLYGON_VERTICES) return null;
    return evaluatePolygonFence(testPoint.latitude, testPoint.longitude, vertices);
  }, [testPoint, vertices]);

  /* ---------------------------------------------------------------- */
  /* Mutations                                                        */
  /* ---------------------------------------------------------------- */

  function persistVertices(nextVertices: GeoVertex[], nextCornerCount = targetCorners) {
    if (!activeBranch) return;
    if (nextVertices.length === 0) {
      deleteBranchDraft(activeBranch.id);
      return;
    }
    saveBranchDraft({
      branchId: activeBranch.id,
      branchName: activeBranch.name,
      cornerCount: clampCornerCount(nextCornerCount),
      vertices: nextVertices.map((v) => ({
        latitude: roundCoord(v.latitude),
        longitude: roundCoord(v.longitude),
      })),
      updatedAt: new Date().toISOString(),
    });
  }

  function handleChangeCornerCount(count: number) {
    if (!activeBranch) return;
    const clamped = clampCornerCount(count);
    setTargetCornersByBranch((prev) => ({ ...prev, [activeBranch.id]: clamped }));
    if (vertices.length > clamped) {
      persistVertices(vertices.slice(0, clamped), clamped);
    } else if (vertices.length > 0) {
      persistVertices(vertices, clamped);
    }
  }

  function handleSeedShape() {
    if (!activeBranch) return;
    const seedRadius = circleBaseline
      ? Math.max(15, Math.min(circleBaseline.radiusMeters * 0.9, 120))
      : DEFAULT_SEED_RADIUS_M;
    const seeded = generateRegularPolygon(
      branchCenter.latitude,
      branchCenter.longitude,
      targetCorners,
      seedRadius
    );
    persistVertices(seeded, targetCorners);
    // Drop simulated worker near the northern edge so admin sees comparison immediately.
    if (!testPoint) {
      setTestPointsByBranch((prev) => ({
        ...prev,
        [activeBranch.id]: {
          latitude: roundCoord(branchCenter.latitude + (seedRadius * 0.45) / 111_320),
          longitude: roundCoord(branchCenter.longitude),
        },
      }));
    }
    setGeoNotice(null);
  }

  function handleSortClockwise() {
    if (vertices.length < 3) return;
    persistVertices(sortVerticesClockwise(vertices));
  }

  function handleUndoCorner() {
    if (vertices.length === 0) return;
    persistVertices(vertices.slice(0, -1));
    setInteractionMode("place");
  }

  function handleRemoveCorner(index: number) {
    const next = vertices.filter((_, idx) => idx !== index);
    persistVertices(next);
    if (next.length < targetCorners) {
      setInteractionMode("place");
    }
  }

  function handleClearDraft() {
    if (!activeBranch) return;
    deleteBranchDraft(activeBranch.id);
    setTestPointsByBranch((prev) => ({ ...prev, [activeBranch.id]: null }));
    setInteractionMode("place");
    setGeoNotice(null);
  }

  function handleMapClick(lat: number, lng: number) {
    if (!activeBranch) return;
    const pt: GeoVertex = { latitude: roundCoord(lat), longitude: roundCoord(lng) };
    if (interactionMode === "simulate") {
      setTestPointsByBranch((prev) => ({ ...prev, [activeBranch.id]: pt }));
      setGeoNotice(null);
      return;
    }

    if (vertices.length < targetCorners) {
      const next = [...vertices, pt];
      persistVertices(next);
      // Automatically switch to worker simulator once the final corner lands.
      if (next.length >= targetCorners) {
        setInteractionMode("simulate");
      }
      setGeoNotice(null);
      return;
    }

    // All corners already placed — treat click as updating simulated worker if in place mode?
    // Keep explicit feedback instead of surprising mutations.
    setGeoNotice(
      `All ${targetCorners} corners are already placed. Drag pins 1–${targetCorners} to adjust walls, or click “Test Employee GPS” to simulate punches.`
    );
  }

  function handleMarkerDrag(id: string, lat: number, lng: number) {
    if (!activeBranch) return;
    const pt: GeoVertex = { latitude: roundCoord(lat), longitude: roundCoord(lng) };
    if (id === "sim-worker") {
      setTestPointsByBranch((prev) => ({ ...prev, [activeBranch.id]: pt }));
      return;
    }
    if (id.startsWith("corner-")) {
      const idx = Number(id.slice("corner-".length));
      if (Number.isInteger(idx) && idx >= 0 && idx < vertices.length) {
        const next = vertices.map((v, i) => (i === idx ? pt : v));
        persistVertices(next);
      }
    }
  }

  function handleDropInsidePreset() {
    if (!activeBranch) return;
    const anchor = centroid ?? branchCenter;
    setTestPointsByBranch((prev) => ({
      ...prev,
      [activeBranch.id]: {
        latitude: roundCoord(anchor.latitude),
        longitude: roundCoord(anchor.longitude),
      },
    }));
    setInteractionMode("simulate");
  }

  function handleDropOutsidePreset() {
    if (!activeBranch) return;
    const anchor = centroid ?? branchCenter;
    const offsetMeters = Math.max((boundingRadiusM || DEFAULT_SEED_RADIUS_M) + 22, 45);
    setTestPointsByBranch((prev) => ({
      ...prev,
      [activeBranch.id]: {
        latitude: roundCoord(anchor.latitude + offsetMeters / 111_320),
        longitude: roundCoord(anchor.longitude),
      },
    }));
    setInteractionMode("simulate");
  }

  function handleUseMyGps() {
    if (!activeBranch || locating) return;
    setGeoNotice(null);
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setGeoNotice("Browser geolocation unavailable — click on the map to drop pin W manually.");
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const pt: GeoVertex = {
          latitude: roundCoord(pos.coords.latitude),
          longitude: roundCoord(pos.coords.longitude),
        };
        setTestPointsByBranch((prev) => ({ ...prev, [activeBranch.id]: pt }));
        setInteractionMode("simulate");
        setFocus({ latitude: pt.latitude, longitude: pt.longitude, zoom: 17 });
        setLocating(false);
      },
      (err) => {
        setGeoNotice(geoErrorCopy(err));
        setLocating(false);
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 5_000 }
    );
  }

  async function handleCopyJson() {
    if (!activeBranch || vertices.length === 0) return;
    const payload = {
      demoOnly: true,
      branchId: activeBranch.id,
      branchName: activeBranch.name,
      shape: vertices.length === 5 ? "Pentagon" : `${vertices.length}-Corner Polygon`,
      cornerCount: vertices.length,
      vertices,
      areaSqMeters: Math.round(areaSqMeters),
      perimeterMeters: Math.round(perimeterMeters),
      wakeUpBoundingRadiusMeters: Math.round(boundingRadiusM),
    };
    try {
      await navigator.clipboard?.writeText(JSON.stringify(payload, null, 2));
      setCopiedJson(true);
      setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      setGeoNotice("Could not copy to clipboard in this browser context.");
    }
  }

  /* ---------------------------------------------------------------- */
  /* Map overlays                                                     */
  /* ---------------------------------------------------------------- */

  const mapCircles: MapCircle[] = useMemo(() => {
    if (!showLiveCircle || !circleBaseline) return [];
    return [
      {
        id: "live-circle-baseline",
        latitude: circleBaseline.latitude,
        longitude: circleBaseline.longitude,
        radiusMeters: circleBaseline.radiusMeters,
        tone: "warn",
        dashed: true,
      },
    ];
  }, [showLiveCircle, circleBaseline]);

  const mapPolygons: MapPolygon[] = useMemo(() => {
    if (vertices.length < 2) return [];
    return [
      {
        id: "demo-corner-fence",
        points: vertices,
        tone: selfIntersecting ? "danger" : "neon",
        fillOpacity: 0.17,
      },
    ];
  }, [vertices, selfIntersecting]);

  const mapMarkers: MapMarker[] = useMemo(() => {
    const out: MapMarker[] = [];
    if (branchHasCoords && activeBranch) {
      out.push({
        id: "branch-anchor",
        latitude: activeBranch.latitude!,
        longitude: activeBranch.longitude!,
        tone: "muted",
        label: `${activeBranch.name} (Saved centre)`,
        lines: circleBaseline
          ? [`Live circular radius: ${circleBaseline.radiusMeters} m`]
          : ["No circular radius configured yet"],
      });
    }

    vertices.forEach((v, idx) => {
      const nextIdx = (idx + 1) % vertices.length;
      const wall = edges[idx];
      const wallNote =
        vertices.length >= 2 && wall
          ? `Wall C${idx + 1}→C${nextIdx + 1}: ${wall.lengthMeters.toFixed(1)} m`
          : "Drag pin to reposition corner";
      out.push({
        id: `corner-${idx}`,
        latitude: v.latitude,
        longitude: v.longitude,
        badge: String(idx + 1),
        tone: selfIntersecting ? "danger" : "neon",
        draggable: true,
        label: `Corner C${idx + 1}`,
        lines: [`${v.latitude.toFixed(6)}, ${v.longitude.toFixed(6)}`, wallNote],
      });
    });

    if (testPoint) {
      const inside = boundaryEval ? boundaryEval.inside : false;
      const lines: string[] = [];
      if (boundaryEval) {
        lines.push(
          `Polygon (Demo): ${inside ? "INSIDE" : "OUTSIDE"} · ${boundaryEval.nearestEdgeMeters.toFixed(1)} m to C${boundaryEval.nearestEdgeIndex + 1}–C${((boundaryEval.nearestEdgeIndex + 1) % vertices.length) + 1}`
        );
      } else {
        lines.push(`Place at least ${MIN_VALID_POLYGON_VERTICES} corners to evaluate polygon`);
      }
      if (circleOnlyEval && circleBaseline) {
        lines.push(
          `Live Circle (${circleBaseline.radiusMeters} m): ${circleOnlyEval.inside ? "INSIDE" : "OUTSIDE"} · ${Math.round(circleOnlyEval.distanceMeters)} m from centre`
        );
      }
      out.push({
        id: "sim-worker",
        latitude: testPoint.latitude,
        longitude: testPoint.longitude,
        badge: "W",
        tone: boundaryEval ? (inside ? "user" : "danger") : "warn",
        selected: true,
        draggable: true,
        label: "Simulated Employee (Drag me)",
        lines,
      });
    }

    return out;
  }, [
    branchHasCoords,
    activeBranch,
    circleBaseline,
    vertices,
    edges,
    selfIntersecting,
    testPoint,
    boundaryEval,
    circleOnlyEval,
  ]);

  /* ---------------------------------------------------------------- */
  /* Render                                                           */
  /* ---------------------------------------------------------------- */

  if (!activeBranch) {
    return (
      <div className="rounded-xl border border-white/10 bg-black/25 p-5 text-sm text-muted">
        Add at least one branch above to try the Pentagon Geofence Lab.
      </div>
    );
  }

  const cornersRemaining = Math.max(0, targetCorners - vertices.length);
  const polygonComplete = vertices.length >= targetCorners;
  const polygonUsable = vertices.length >= MIN_VALID_POLYGON_VERTICES;

  const discrepancy:
    | "agree_inside"
    | "agree_outside"
    | "circle_false_accept"
    | "circle_false_reject"
    | null =
    comparison && comparison.circle
      ? comparison.circle.inside && !comparison.polygon.inside
        ? "circle_false_accept"
        : !comparison.circle.inside && comparison.polygon.inside
          ? "circle_false_reject"
          : comparison.polygon.inside
            ? "agree_inside"
            : "agree_outside"
      : null;

  return (
    <section
      className="relative overflow-hidden rounded-2xl border border-neon/25 bg-[#120922]/90 shadow-[0_18px_50px_rgba(0,0,0,0.45)]"
      aria-label="Pentagon Geofence Demo Sandbox"
    >
      <div className="accent-line" aria-hidden="true" />

      {/* Top Sandbox Banner ------------------------------------------- */}
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.08] bg-neon/[0.04] px-4 py-3.5 sm:px-5">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="chip chip--warn">DEMO SANDBOX · NOT ENFORCED LIVE</span>
            <h3 className="text-xs font-bold tracking-[0.22em] text-ink uppercase">
              Pentagon &amp; Multi-Corner Geofence Lab
            </h3>
          </div>
          <p className="text-[11px] text-muted">
            Mark exact property corners on the street map (5-corner pentagon by default, 4–8 corners
            for rectangular or L-shaped compounds). Drafts save only in this browser — live mobile
            and tablet clocking still use the saved circular geofence.
          </p>
        </div>
        {onClose ? (
          <button type="button" onClick={onClose} className="btn btn--ghost flex-none px-3 py-1.5 text-xs">
            Hide Demo
          </button>
        ) : null}
      </header>

      <div className="space-y-4 p-4 sm:p-5">
        {/* Controls Toolbar ------------------------------------------- */}
        <div className="grid gap-3 rounded-xl border border-white/[0.07] bg-black/25 p-3.5 md:grid-cols-12">
          <div className="md:col-span-5">
            <label
              htmlFor="pentagon-demo-branch"
              className="mb-1.5 block text-[10px] font-bold tracking-[0.18em] text-muted uppercase"
            >
              Preview Branch (Read-Only)
            </label>
            <select
              id="pentagon-demo-branch"
              value={activeBranch.id}
              onChange={(e) => {
                const nextId = Number(e.target.value);
                if (Number.isInteger(nextId)) {
                  onSelectBranchId(nextId);
                  setFocus(null);
                  setGeoNotice(null);
                }
              }}
              className="w-full rounded-xl border border-white/10 bg-[#160c28] px-3 py-2 text-sm text-ink outline-none transition focus:border-neon/50"
            >
              {branches.map((b) => {
                const hasDraft = Boolean(drafts[String(b.id)]?.vertices.length);
                const radiusInfo =
                  b.geofenceRadiusMeters !== null && b.geofenceRadiusMeters > 0
                    ? `Live circle ${b.geofenceRadiusMeters} m`
                    : "No live circle";
                return (
                  <option key={b.id} value={b.id}>
                    {b.name} — {radiusInfo}
                    {hasDraft ? " ★ Draft" : ""}
                  </option>
                );
              })}
            </select>
          </div>

          <div className="md:col-span-4">
            <span className="mb-1.5 block text-[10px] font-bold tracking-[0.18em] text-muted uppercase">
              Target Corners ({MIN_POLYGON_CORNERS}–{MAX_POLYGON_CORNERS})
            </span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Target corner count">
              {CORNER_COUNT_OPTIONS.map((count) => {
                const active = targetCorners === count;
                return (
                  <button
                    key={count}
                    type="button"
                    onClick={() => handleChangeCornerCount(count)}
                    className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-bold transition ${
                      active
                        ? "border-neon/60 bg-neon/15 text-neon shadow-[0_0_12px_rgba(0,230,118,0.2)]"
                        : "border-white/10 bg-white/[0.04] text-muted hover:border-white/25 hover:text-ink"
                    }`}
                  >
                    {count === 5 ? "5 · Pentagon" : count}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="md:col-span-3">
            <span className="mb-1.5 block text-[10px] font-bold tracking-[0.18em] text-muted uppercase">
              Map Click Action
            </span>
            <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Map click mode">
              <button
                type="button"
                onClick={() => setInteractionMode("place")}
                className={`rounded-lg border px-2 py-1.5 text-[10px] font-bold tracking-[0.08em] uppercase transition ${
                  interactionMode === "place"
                    ? "border-neon/60 bg-neon/15 text-neon"
                    : "border-white/10 bg-white/[0.04] text-muted hover:text-ink"
                }`}
              >
                Corners ({vertices.length}/{targetCorners})
              </button>
              <button
                type="button"
                onClick={() => setInteractionMode("simulate")}
                className={`rounded-lg border px-2 py-1.5 text-[10px] font-bold tracking-[0.08em] uppercase transition ${
                  interactionMode === "simulate"
                    ? "border-warn/60 bg-warn/15 text-warn"
                    : "border-white/10 bg-white/[0.04] text-muted hover:text-ink"
                }`}
              >
                Test GPS (W)
              </button>
            </div>
          </div>
        </div>

        {/* Action Strip ----------------------------------------------- */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleSeedShape}
              className="rounded-lg border border-neon/40 bg-neon/10 px-3 py-1.5 text-[10px] font-bold tracking-[0.14em] text-neon uppercase transition hover:bg-neon/20"
            >
              <IconPlus className="mr-1 inline-block h-3.5 w-3.5 align-[-2px]" />
              Seed {targetCorners}-Corner Fence
            </button>
            <button
              type="button"
              onClick={handleSortClockwise}
              disabled={vertices.length < 3}
              className={`rounded-lg border px-3 py-1.5 text-[10px] font-bold tracking-[0.14em] uppercase transition disabled:opacity-40 ${
                selfIntersecting
                  ? "border-danger/60 bg-danger/15 text-danger hover:bg-danger/25"
                  : "border-white/10 bg-white/[0.04] text-muted hover:border-white/25 hover:text-ink"
              }`}
            >
              {selfIntersecting ? "Untwist Crossed Corners" : "Auto-Order Clockwise"}
            </button>
            <button
              type="button"
              onClick={handleUndoCorner}
              disabled={vertices.length === 0}
              className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-[10px] font-bold tracking-[0.14em] text-muted uppercase transition hover:border-white/25 hover:text-ink disabled:opacity-40"
            >
              Undo Corner
            </button>
            <button
              type="button"
              onClick={handleClearDraft}
              disabled={vertices.length === 0 && !testPoint}
              className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-[10px] font-bold tracking-[0.14em] text-muted uppercase transition hover:border-danger/40 hover:text-danger disabled:opacity-40"
            >
              Reset
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {circleBaseline ? (
              <button
                type="button"
                onClick={() => setShowLiveCircle((v) => !v)}
                className={`rounded-lg border px-2.5 py-1.5 text-[10px] font-bold tracking-[0.12em] uppercase transition ${
                  showLiveCircle
                    ? "border-warn/50 bg-warn/15 text-warn"
                    : "border-white/10 bg-white/[0.04] text-muted hover:text-ink"
                }`}
              >
                {showLiveCircle ? `Hide Live Circle (${circleBaseline.radiusMeters} m)` : "Show Live Circle"}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                const target = polygonUsable && centroid ? centroid : branchCenter;
                const zoomRadius = Math.max(
                  circleBaseline?.radiusMeters ?? DEFAULT_SEED_RADIUS_M,
                  boundingRadiusM || 0
                );
                setFocus({
                  latitude: target.latitude,
                  longitude: target.longitude,
                  zoom: zoomForRadius(zoomRadius),
                });
              }}
              className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-[10px] font-bold tracking-[0.12em] text-muted uppercase transition hover:border-white/25 hover:text-ink"
            >
              <IconLocate className="mr-1 inline-block h-3.5 w-3.5 align-[-2px]" />
              Recentre
            </button>
          </div>
        </div>

        {/* Main Workspace: Interactive Map + Diagnostics -------------- */}
        <div className="grid gap-4 lg:grid-cols-12">
          {/* Left 7 columns: Interactive Street Map */}
          <div className="space-y-2 lg:col-span-7">
            <MapCanvas
              center={branchCenter}
              zoom={defaultZoom}
              fit={false}
              focus={focus}
              circles={mapCircles}
              polygons={mapPolygons}
              markers={mapMarkers}
              interactive
              height={430}
              onMapClick={handleMapClick}
              onMarkerDrag={handleMarkerDrag}
              ariaLabel={`Pentagon geofence corner map for ${activeBranch.name}`}
            />

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
              <span>
                {!branchHasCoords ? (
                  <>
                    <span className="text-warn">No live GPS centre on {activeBranch.name}</span> — map
                    opens at default Bulawayo coordinates. Click anywhere to place corner{" "}
                    <span className="font-mono text-neon">C1</span>.
                  </>
                ) : !polygonComplete ? (
                  <>
                    Click the map to place corner{" "}
                    <span className="font-mono font-bold text-neon">C{vertices.length + 1}</span> (
                    {cornersRemaining} remaining), or click{" "}
                    <span className="text-ink">Seed {targetCorners}-Corner Fence</span> and drag pins.
                  </>
                ) : (
                  <>
                    All <span className="font-mono text-neon">{targetCorners}</span> corners placed — drag
                    any numbered corner pin onto exact gates/walls, or drag{" "}
                    <span className="font-mono font-bold text-warn">W</span> to test GPS punches.
                  </>
                )}
              </span>
            </div>

            {geoNotice ? (
              <p
                role="status"
                className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[11px] text-warn"
              >
                {geoNotice}
              </p>
            ) : null}
          </div>

          {/* Right 5 columns: Geometry Metrics, Simulator & Corners */}
          <div className="space-y-3 lg:col-span-5">
            {selfIntersecting ? (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 rounded-xl border border-danger/50 bg-danger/10 px-3.5 py-2.5 text-xs text-danger"
              >
                <span>
                  Crossing edges detected — corners were placed out of perimeter order.
                </span>
                <button
                  type="button"
                  onClick={handleSortClockwise}
                  className="flex-none rounded-lg border border-danger/50 bg-danger/20 px-2.5 py-1 text-[10px] font-bold uppercase hover:bg-danger/30"
                >
                  Fix Order
                </button>
              </div>
            ) : null}

            {/* Card 1: Circle vs Pentagon Geometry */}
            <div className="glass-inset space-y-2.5 p-3.5">
              <div className="flex items-center justify-between">
                <h4 className="text-[10px] font-bold tracking-[0.2em] text-muted uppercase">
                  Polygon Footprint vs. Live Circle
                </h4>
                <span className="font-mono text-[11px] text-neon">
                  {vertices.length}/{targetCorners} corners
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-lg border border-white/[0.06] bg-black/25 px-3 py-2">
                  <span className="block text-[10px] text-muted uppercase">Corner Fence Area</span>
                  <span className="mt-0.5 block font-mono text-sm font-bold text-ink">
                    {polygonUsable ? formatArea(areaSqMeters) : "Place ≥ 3 corners"}
                  </span>
                </div>
                <div className="rounded-lg border border-white/[0.06] bg-black/25 px-3 py-2">
                  <span className="block text-[10px] text-muted uppercase">Live Circle Area</span>
                  <span className="mt-0.5 block font-mono text-sm font-bold text-warn">
                    {circleBaseline ? formatArea(circleAreaM2) : "Not configured"}
                  </span>
                </div>
                <div className="rounded-lg border border-white/[0.06] bg-black/25 px-3 py-2">
                  <span className="block text-[10px] text-muted uppercase">Perimeter</span>
                  <span className="mt-0.5 block font-mono text-sm font-semibold text-ink">
                    {polygonUsable ? `${perimeterMeters.toFixed(1)} m` : "—"}
                  </span>
                </div>
                <div className="rounded-lg border border-white/[0.06] bg-black/25 px-3 py-2">
                  <span className="block text-[10px] text-muted uppercase">
                    {areaDiffPct !== null ? "Area vs. Circle" : "Bounding Wake Radius"}
                  </span>
                  <span className="mt-0.5 block font-mono text-sm font-semibold text-ink">
                    {areaDiffPct !== null
                      ? `${areaDiffPct > 0 ? "+" : ""}${areaDiffPct.toFixed(0)}%`
                      : polygonUsable
                        ? `${Math.ceil(boundingRadiusM)} m`
                        : "—"}
                  </span>
                </div>
              </div>
              {polygonUsable ? (
                <p className="text-[11px] text-muted">
                  Future Phase 2 Android wake-up circle:{" "}
                  <span className="font-mono text-ink/80">{Math.ceil(boundingRadiusM)} m</span> around
                  centroid before exact wall containment check.
                </p>
              ) : null}
            </div>

            {/* Card 2: Interactive Punch Simulator */}
            <div className="glass-inset space-y-2.5 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-[10px] font-bold tracking-[0.2em] text-muted uppercase">
                  Test Employee Punch (Pin W)
                </h4>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={handleDropInsidePreset}
                    className="rounded-md border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[10px] font-semibold text-muted hover:border-neon/40 hover:text-neon"
                  >
                    Drop Inside
                  </button>
                  <button
                    type="button"
                    onClick={handleDropOutsidePreset}
                    className="rounded-md border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[10px] font-semibold text-muted hover:border-warn/40 hover:text-warn"
                  >
                    Drop Outside
                  </button>
                  <button
                    type="button"
                    onClick={handleUseMyGps}
                    disabled={locating}
                    className="rounded-md border border-neon/40 bg-neon/10 px-2 py-0.5 text-[10px] font-semibold text-neon hover:bg-neon/20 disabled:opacity-50"
                  >
                    {locating ? "GPS…" : "My GPS"}
                  </button>
                </div>
              </div>

              {!testPoint ? (
                <p className="rounded-lg border border-dashed border-white/10 px-3 py-3 text-[11px] text-muted">
                  Switch to <span className="font-semibold text-warn">Test GPS (W)</span> or click{" "}
                  <span className="text-ink">Drop Inside</span> / <span className="text-ink">Drop Outside</span> to
                  simulate an employee clocking in here.
                </p>
              ) : (
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div
                      className={`rounded-lg border px-3 py-2 ${
                        !boundaryEval
                          ? "border-white/10 bg-black/25"
                          : boundaryEval.inside
                            ? "border-neon/40 bg-neon/10"
                            : "border-danger/40 bg-danger/10"
                      }`}
                    >
                      <span className="block text-[10px] tracking-[0.12em] text-muted uppercase">
                        Corner Fence (Demo)
                      </span>
                      {boundaryEval ? (
                        <>
                          <span
                            className={`mt-0.5 block font-mono text-sm font-bold ${
                              boundaryEval.inside ? "text-neon" : "text-danger"
                            }`}
                          >
                            {boundaryEval.inside ? "ACCEPTED · INSIDE" : "REJECTED · OUTSIDE"}
                          </span>
                          <span className="mt-0.5 block text-[10px] text-muted">
                            {boundaryEval.nearestEdgeMeters.toFixed(1)} m{" "}
                            {boundaryEval.inside ? "inside wall" : "outside wall"} (C
                            {boundaryEval.nearestEdgeIndex + 1}–C
                            {((boundaryEval.nearestEdgeIndex + 1) % vertices.length) + 1})
                          </span>
                        </>
                      ) : (
                        <span className="mt-0.5 block text-[11px] text-muted">
                          Place ≥ {MIN_VALID_POLYGON_VERTICES} corners
                        </span>
                      )}
                    </div>

                    <div
                      className={`rounded-lg border px-3 py-2 ${
                        !circleOnlyEval
                          ? "border-white/10 bg-black/25"
                          : circleOnlyEval.inside
                            ? "border-warn/40 bg-warn/10"
                            : "border-danger/40 bg-danger/10"
                      }`}
                    >
                      <span className="block text-[10px] tracking-[0.12em] text-muted uppercase">
                        Circular Fence (Live)
                      </span>
                      {circleOnlyEval && circleBaseline ? (
                        <>
                          <span
                            className={`mt-0.5 block font-mono text-sm font-bold ${
                              circleOnlyEval.inside ? "text-warn" : "text-danger"
                            }`}
                          >
                            {circleOnlyEval.inside ? "ACCEPTED · INSIDE" : "REJECTED · OUTSIDE"}
                          </span>
                          <span className="mt-0.5 block text-[10px] text-muted">
                            {Math.round(circleOnlyEval.distanceMeters)} m from centre (limit{" "}
                            {circleBaseline.radiusMeters} m)
                          </span>
                        </>
                      ) : (
                        <span className="mt-0.5 block text-[11px] text-muted">No live circle set</span>
                      )}
                    </div>
                  </div>

                  {discrepancy === "circle_false_accept" ? (
                    <p className="rounded-lg border border-neon/40 bg-neon/10 px-3 py-2 text-[11px] text-neon">
                      Spillover caught: the current circular radius accepts this outside point, while
                      the corner fence keeps punches strictly inside your property line.
                    </p>
                  ) : discrepancy === "circle_false_reject" ? (
                    <p className="rounded-lg border border-neon/40 bg-neon/10 px-3 py-2 text-[11px] text-neon">
                      Clipped corner fixed: the current circular radius rejects this corner of your
                      compound, while the corner fence accepts it cleanly.
                    </p>
                  ) : null}
                </div>
              )}
            </div>

            {/* Card 3: Corner Coordinates & Export */}
            <div className="glass-inset space-y-2 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-[10px] font-bold tracking-[0.2em] text-muted uppercase">
                  Corner Pins (Local Browser Draft)
                </h4>
                <button
                  type="button"
                  onClick={() => void handleCopyJson()}
                  disabled={vertices.length === 0}
                  className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[10px] font-semibold text-muted hover:border-neon/40 hover:text-neon disabled:opacity-40"
                >
                  {copiedJson ? (
                    <>
                      <IconCheck className="h-3 w-3 text-neon" /> Copied JSON
                    </>
                  ) : (
                    "Copy Polygon JSON"
                  )}
                </button>
              </div>

              {vertices.length === 0 ? (
                <p className="py-2 text-[11px] text-muted">
                  No corners saved for {activeBranch.name} yet. Click the street map to start marking{" "}
                  <span className="font-mono text-neon">C1</span>.
                </p>
              ) : (
                <ul className="scroll-thin max-h-40 divide-y divide-white/[0.05] overflow-y-auto rounded-lg border border-white/[0.06] bg-black/25">
                  {vertices.map((v, idx) => {
                    const nextIdx = (idx + 1) % vertices.length;
                    const wall = edges[idx];
                    return (
                      <li
                        key={`${idx}-${v.latitude}-${v.longitude}`}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="inline-flex h-5 w-5 flex-none items-center justify-center rounded-full bg-neon/20 font-mono text-[10px] font-bold text-neon">
                            {idx + 1}
                          </span>
                          <span className="truncate font-mono text-ink/85">
                            {v.latitude.toFixed(6)}, {v.longitude.toFixed(6)}
                          </span>
                        </div>
                        <div className="flex flex-none items-center gap-2">
                          {vertices.length >= 2 && wall ? (
                            <span className="font-mono text-[10px] text-muted">
                              →C{nextIdx + 1}: {wall.lengthMeters.toFixed(1)}m
                            </span>
                          ) : null}
                          <button
                            type="button"
                            onClick={() => handleRemoveCorner(idx)}
                            aria-label={`Remove corner C${idx + 1}`}
                            className="rounded px-1.5 py-0.5 text-[10px] text-muted hover:bg-danger/15 hover:text-danger"
                          >
                            ✕
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
