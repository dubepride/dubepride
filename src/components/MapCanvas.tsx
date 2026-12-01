"use client";

/**
 * ============================================================================
 *  MapCanvas — the shared Leaflet surface (Phase 18)
 * ============================================================================
 *
 *  One small, reusable map used by BOTH new admin and employee surfaces:
 *    • Settings → Branches   (draggable geofence centre + radius circle)
 *    • My Portal             (sites + your live GPS position)
 *
 *  Design notes
 *  ────────────
 *  • SSR-safe: `leaflet` touches `window` at import time, so the library is
 *    imported dynamically INSIDE an effect and never evaluated on the server
 *    (only its TYPES are imported statically — erased at compile time).
 *  • Graceful degradation: when no tile provider is configured the component
 *    draws a self-contained SVG schematic of the fence(s) and marker(s). The
 *    map is a courtesy layer — the geofence verdict is always server-side, so
 *    a missing tile key can never produce a false clock-in.
 *  • Theme-matched pins are Leaflet `divIcon`s (no broken default marker PNGs
 *    under bundlers).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type * as LeafletNS from "leaflet";
import "leaflet/dist/leaflet.css";
import {
  isDemoTiles,
  isMapConfigured,
  mapAttribution,
  tileUrlTemplate,
  TILE_SUBDOMAINS,
  zoomForRadius,
} from "@/lib/maps";

export type MapTone = "neon" | "muted" | "danger" | "user" | "warn";

export interface MapMarker {
  id: string;
  latitude: number;
  longitude: number;
  label?: string;
  /** Short 1–2 char corner/role badge rendered inside the pin (e.g. "1".."8", "W"). */
  badge?: string;
  /** Extra plain-text tooltip lines shown beneath the label. */
  lines?: string[];
  tone?: MapTone;
  /** When true (and interactive) the pin can be dragged; fires onMarkerDrag. */
  draggable?: boolean;
  /** Draw a highlight ring (used by the Field Tracker directory). */
  selected?: boolean;
}

export interface MapCircle {
  id: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  tone?: "neon" | "muted" | "warn";
  dashed?: boolean;
}

export interface MapPolygon {
  id: string;
  points: { latitude: number; longitude: number }[];
  tone?: "neon" | "muted" | "danger" | "warn";
  dashed?: boolean;
  fillOpacity?: number;
}

export interface MapCanvasProps {
  /** Fallback centre (used when there is nothing to fit, or fit={false}). */
  center: { latitude: number; longitude: number };
  zoom?: number;
  markers?: MapMarker[];
  circles?: MapCircle[];
  polygons?: MapPolygon[];
  /** Pan/zoom when true; a static diagram when false. */
  interactive?: boolean;
  /** Fit the view to all circles/polygons/markers (default true). */
  fit?: boolean;
  /** Pan/zoom to this point whenever it changes (e.g. "centre on me"). */
  focus?: { latitude: number; longitude: number; zoom?: number } | null;
  /** Enables drag-to-position on markers flagged `draggable`. */
  onMarkerDrag?: (id: string, latitude: number, longitude: number) => void;
  /** Fired when a pin is clicked (e.g. select it in a directory). */
  onMarkerClick?: (id: string) => void;
  /** Fired when a fence circle is clicked (e.g. filter to that branch). */
  onCircleClick?: (id: string) => void;
  /** Fired when a polygon fence is clicked. */
  onPolygonClick?: (id: string) => void;
  /** Enables click-to-position anywhere on the map. */
  onMapClick?: (latitude: number, longitude: number) => void;
  height?: number | string;
  className?: string;
  ariaLabel?: string;
}

const FALLBACK_HEIGHT = 320;

function heightValue(height: number | string | undefined): string {
  if (typeof height === "number") return `${height}px`;
  return height ?? `${FALLBACK_HEIGHT}px`;
}

/* ================================================================== */
/* Schematic fallback (no tile provider configured)                    */
/* ================================================================== */

const METRES_PER_DEG_LAT = 111_320;

function toneColors(tone: "neon" | "muted" | "danger" | "warn" = "neon") {
  switch (tone) {
    case "danger":
      return { color: "#ff5252", fillColor: "#ff5252", svgFill: "rgba(255,82,82,0.12)" };
    case "warn":
      return { color: "#ffc400", fillColor: "#ffc400", svgFill: "rgba(255,196,0,0.10)" };
    case "muted":
      return { color: "rgba(160,174,192,0.7)", fillColor: "#a0aec0", svgFill: "rgba(160,174,192,0.08)" };
    default:
      return { color: "#00e676", fillColor: "#00e676", svgFill: "rgba(0,230,118,0.12)" };
  }
}

function markerFillColor(tone: MapTone): string {
  switch (tone) {
    case "user":
    case "neon":
      return "#00e676";
    case "danger":
      return "#ff5252";
    case "warn":
      return "#ffc400";
    default:
      return "#ffffff";
  }
}

function SchematicMap({
  center,
  markers,
  circles,
  polygons,
  height,
  className,
  ariaLabel,
}: Pick<
  MapCanvasProps,
  "center" | "markers" | "circles" | "polygons" | "height" | "className" | "ariaLabel"
>) {
  const view = 200; // viewBox is -100..100
  const pad = 12;

  const { circleItems, polygonItems, markerItems, maxExtent } = useMemo(() => {
    const mPerDegLng = METRES_PER_DEG_LAT * Math.max(0.05, Math.cos((center.latitude * Math.PI) / 180));
    const project = (lat: number, lng: number) => ({
      x: (lng - center.longitude) * mPerDegLng,
      y: -(lat - center.latitude) * METRES_PER_DEG_LAT,
    });

    const builtCircles = (circles ?? []).map((c) => {
      const p = project(c.latitude, c.longitude);
      return {
        ...p,
        r: c.radiusMeters,
        tone: c.tone ?? ("neon" as const),
        dashed: Boolean(c.dashed),
      };
    });

    const builtPolygons = (polygons ?? []).map((poly) => ({
      points: poly.points.map((pt) => project(pt.latitude, pt.longitude)),
      tone: poly.tone ?? ("neon" as const),
      dashed: Boolean(poly.dashed),
    }));

    const builtMarkers = (markers ?? []).map((m) => {
      const p = project(m.latitude, m.longitude);
      return {
        ...p,
        tone: m.tone ?? ("muted" as const),
        label: m.label ?? "",
        badge: m.badge ?? "",
        lines: m.lines ?? [],
        selected: Boolean(m.selected),
      };
    });

    let extent = 1;
    for (const c of builtCircles) {
      extent = Math.max(extent, Math.abs(c.x) + c.r, Math.abs(c.y) + c.r);
    }
    for (const poly of builtPolygons) {
      for (const pt of poly.points) {
        extent = Math.max(extent, Math.abs(pt.x), Math.abs(pt.y));
      }
    }
    for (const m of builtMarkers) {
      extent = Math.max(extent, Math.abs(m.x), Math.abs(m.y));
    }

    return {
      circleItems: builtCircles,
      polygonItems: builtPolygons,
      markerItems: builtMarkers,
      maxExtent: extent,
    };
  }, [center.latitude, center.longitude, markers, circles, polygons]);

  const scale = (view / 2 - pad) / maxExtent; // metres → svg units

  return (
    <div
      className={`bb-map bb-map--schematic ${className ?? ""}`}
      style={{ height: heightValue(height) }}
      role="img"
      aria-label={ariaLabel ?? "Geofence schematic"}
    >
      <svg viewBox={`${-view / 2} ${-view / 2} ${view} ${view}`} className="h-full w-full" preserveAspectRatio="xMidYMid meet">
        {/* faint metre grid */}
        <defs>
          <pattern id="bb-grid" width="20" height="20" patternUnits="userSpaceOnUse">
            <path d="M20 0 L0 0 0 20" fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="0.4" />
          </pattern>
        </defs>
        <rect x={-view / 2} y={-view / 2} width={view} height={view} fill="url(#bb-grid)" />

        {circleItems.map((it, i) => {
          const palette = toneColors(it.tone);
          return (
            <circle
              key={`c${i}`}
              cx={it.x * scale}
              cy={it.y * scale}
              r={Math.max(2, it.r * scale)}
              fill={palette.svgFill}
              stroke={palette.color}
              strokeWidth="0.8"
              strokeDasharray={it.dashed ? "3 2" : undefined}
            />
          );
        })}

        {polygonItems.map((poly, i) => {
          if (poly.points.length < 2) return null;
          const palette = toneColors(poly.tone);
          const ptsAttr = poly.points
            .map((pt) => `${(pt.x * scale).toFixed(2)},${(pt.y * scale).toFixed(2)}`)
            .join(" ");
          if (poly.points.length === 2) {
            return (
              <line
                key={`p${i}`}
                x1={poly.points[0].x * scale}
                y1={poly.points[0].y * scale}
                x2={poly.points[1].x * scale}
                y2={poly.points[1].y * scale}
                stroke={palette.color}
                strokeWidth="1.0"
                strokeDasharray="3 2"
              />
            );
          }
          return (
            <polygon
              key={`p${i}`}
              points={ptsAttr}
              fill={palette.svgFill}
              stroke={palette.color}
              strokeWidth="1.1"
              strokeLinejoin="round"
              strokeDasharray={poly.dashed ? "3 2" : undefined}
            />
          );
        })}

        {markerItems.map((it, i) => (
          <g key={`m${i}`}>
            <title>{[it.label, ...it.lines].filter(Boolean).join(" — ")}</title>
            {it.selected ? (
              <circle
                cx={it.x * scale}
                cy={it.y * scale}
                r={7}
                fill="none"
                stroke={it.tone === "danger" ? "#ff5252" : "#00e676"}
                strokeWidth="1.4"
              />
            ) : null}
            <circle
              cx={it.x * scale}
              cy={it.y * scale}
              r={it.badge ? 4.6 : it.tone === "user" ? 4 : 3}
              fill={markerFillColor(it.tone)}
              stroke="rgba(0,0,0,0.6)"
              strokeWidth="0.6"
            />
            {it.badge ? (
              <text
                x={it.x * scale}
                y={it.y * scale + 1.5}
                textAnchor="middle"
                fontSize="4.2"
                fontWeight="800"
                fill={it.tone === "danger" ? "#ffffff" : "#0a0a0a"}
              >
                {it.badge}
              </text>
            ) : it.label ? (
              <text
                x={it.x * scale}
                y={it.y * scale - 6}
                textAnchor="middle"
                fontSize="5"
                fill="#ffffff"
                style={{ paintOrder: "stroke", stroke: "rgba(0,0,0,0.75)", strokeWidth: 1.4 }}
              >
                {it.label}
              </text>
            ) : null}
          </g>
        ))}

        {/* centre crosshair */}
        <circle cx={0} cy={0} r={0.9} fill="rgba(255,255,255,0.55)" />
      </svg>
      <p className="bb-map__note">
        Schematic view — set <code>NEXT_PUBLIC_GEOAPIFY_API_KEY</code> (or allow the
        OSM demo tiles) for map imagery. Distances are exact.
      </p>
    </div>
  );
}

/* ================================================================== */
/* Leaflet map                                                         */
/* ================================================================== */

export default function MapCanvas(props: MapCanvasProps) {
  const {
    center,
    zoom,
    markers = [],
    circles = [],
    polygons = [],
    interactive = true,
    fit = true,
    focus = null,
    onMarkerDrag,
    onMarkerClick,
    onCircleClick,
    onPolygonClick,
    onMapClick,
    height,
    className = "",
    ariaLabel = "Map",
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<LeafletNS.Map | null>(null);
  const circleLayerRef = useRef<LeafletNS.LayerGroup | null>(null);
  const polygonLayerRef = useRef<LeafletNS.LayerGroup | null>(null);
  const markerLayerRef = useRef<LeafletNS.LayerGroup | null>(null);
  const leafletRef = useRef<typeof LeafletNS | null>(null);
  const markerPoolRef = useRef<Map<string, LeafletNS.Marker>>(new Map());
  const lastFitKeyRef = useRef<string | null>(null);
  const [tilesFailed, setTilesFailed] = useState(false);
  const [ready, setReady] = useState(false);

  // Keep the latest callbacks without forcing the map to rebuild.
  const dragCb = useRef(onMarkerDrag);
  const clickCb = useRef(onMapClick);
  const markerClickCb = useRef(onMarkerClick);
  const circleClickCb = useRef(onCircleClick);
  const polygonClickCb = useRef(onPolygonClick);
  useEffect(() => {
    dragCb.current = onMarkerDrag;
    clickCb.current = onMapClick;
    markerClickCb.current = onMarkerClick;
    circleClickCb.current = onCircleClick;
    polygonClickCb.current = onPolygonClick;
  });

  const configured = useMemo(() => isMapConfigured(), []);
  const demo = useMemo(() => isDemoTiles(), []);

  // ── Mount / unmount the Leaflet map (once) ──────────────────────────
  useEffect(() => {
    if (!configured) return;
    let cancelled = false;

    (async () => {
      const mod = await import("leaflet");
      const L = ((mod as unknown as { default?: typeof LeafletNS }).default ??
        mod) as typeof LeafletNS;
      if (cancelled || !containerRef.current) return;

      leafletRef.current = L;
      const map = L.map(containerRef.current, {
        center: [center.latitude, center.longitude],
        zoom: zoom ?? 16,
        zoomControl: interactive,
        dragging: interactive,
        scrollWheelZoom: interactive,
        doubleClickZoom: interactive,
        boxZoom: interactive,
        keyboard: interactive,
        touchZoom: interactive,
        attributionControl: true,
        preferCanvas: true,
      });
      mapRef.current = map;

      const template = tileUrlTemplate();
      if (template) {
        const layer = L.tileLayer(template, {
          attribution: mapAttribution(),
          subdomains: TILE_SUBDOMAINS,
          maxZoom: 20,
          crossOrigin: true,
        });
        layer.on("tileerror", () => setTilesFailed(true));
        layer.addTo(map);
      }

      if (interactive) {
        map.on("click", (e: LeafletNS.LeafletMouseEvent) => {
          clickCb.current?.(e.latlng.lat, e.latlng.lng);
        });
      }

      circleLayerRef.current = L.layerGroup().addTo(map);
      polygonLayerRef.current = L.layerGroup().addTo(map);
      markerLayerRef.current = L.layerGroup().addTo(map);
      setReady(true);
      // Recompute layout once the container has its final size.
      requestAnimationFrame(() => map.invalidateSize());
    })();

    const markerPool = markerPoolRef.current;

    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
      circleLayerRef.current = null;
      polygonLayerRef.current = null;
      markerLayerRef.current = null;
      markerPool.clear();
      lastFitKeyRef.current = null;
      setReady(false);
    };
    // Mount once — overlays are handled by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configured]);

  // Fence geometry — NOT live markers — decides the initial viewport, so a
  // 10-second poll can never yank the user's pan/zoom while they explore.
  const fitKey = useMemo(
    () =>
      [
        ...circles.map(
          (c) => `c:${c.id}:${c.latitude.toFixed(6)}:${c.longitude.toFixed(6)}:${c.radiusMeters}`
        ),
        ...polygons.map(
          (p) =>
            `p:${p.id}:${p.points.map((pt) => `${pt.latitude.toFixed(6)},${pt.longitude.toFixed(6)}`).join(";")}`
        ),
      ].join("|"),
    [circles, polygons]
  );

  // ── (Re)draw overlays whenever the data changes ─────────────────────
  useEffect(() => {
    const L = leafletRef.current;
    const map = mapRef.current;
    const circleGroup = circleLayerRef.current;
    const polygonGroup = polygonLayerRef.current;
    const markerGroup = markerLayerRef.current;
    if (!ready || !L || !map || !circleGroup || !polygonGroup || !markerGroup) return;

    // Circles are cheap and few — redraw them each time.
    circleGroup.clearLayers();
    for (const c of circles) {
      const tone = c.tone ?? "neon";
      const palette = toneColors(tone);
      const circle = L.circle([c.latitude, c.longitude], {
        radius: c.radiusMeters,
        color: palette.color,
        weight: tone === "neon" ? 2 : 1.5,
        dashArray: c.dashed ? "6 5" : undefined,
        fillColor: palette.fillColor,
        fillOpacity: tone === "neon" ? 0.12 : 0.06,
        interactive: Boolean(circleClickCb.current),
      });
      if (circleClickCb.current) {
        circle.on("click", () => circleClickCb.current?.(c.id));
      }
      circle.addTo(circleGroup);
    }

    // Polygons / corner-placement polylines.
    polygonGroup.clearLayers();
    for (const p of polygons) {
      if (p.points.length < 2) continue;
      const palette = toneColors(p.tone ?? "neon");
      const latlngs = p.points.map((pt) => [pt.latitude, pt.longitude] as [number, number]);
      const layer =
        p.points.length === 2
          ? L.polyline(latlngs, {
              color: palette.color,
              weight: 2,
              dashArray: "6 5",
              interactive: Boolean(polygonClickCb.current),
            })
          : L.polygon(latlngs, {
              color: palette.color,
              weight: 2.2,
              dashArray: p.dashed ? "6 5" : undefined,
              fillColor: palette.fillColor,
              fillOpacity: p.fillOpacity ?? 0.16,
              interactive: Boolean(polygonClickCb.current),
            });
      if (polygonClickCb.current) {
        layer.on("click", () => polygonClickCb.current?.(p.id));
      }
      layer.addTo(polygonGroup);
    }

    // Markers are pooled by id: a poll updates position/tooltip in place
    // instead of destroying and recreating every pin (which would close a
    // hover tooltip mid-read).
    const seen = new Set<string>();
    for (const m of markers) {
      seen.add(m.id);
      const tone = m.tone ?? "muted";
      const selected = m.selected ? " bb-pin--selected" : "";
      const hasBadge = typeof m.badge === "string" && m.badge.trim() !== "";
      const badged = hasBadge ? " bb-pin--badged" : "";
      const icon = L.divIcon({
        className: "bb-pin-wrap",
        html: `<span class="bb-pin bb-pin--${tone}${selected}${badged}" title="${escapeHtml(m.label ?? "")}">${hasBadge ? escapeHtml(m.badge!) : ""}</span>`,
        iconSize: hasBadge ? [24, 24] : [18, 18],
        iconAnchor: hasBadge ? [12, 12] : [9, 9],
      });
      const tip = tooltipHtml(m);

      let marker = markerPoolRef.current.get(m.id);
      if (!marker) {
        marker = L.marker([m.latitude, m.longitude], {
          icon,
          draggable: Boolean(m.draggable && interactive),
          keyboard: false,
        });
        if (tip) {
          marker.bindTooltip(tip, {
            direction: "top",
            offset: [0, -10],
            className: "bb-map-tip",
            opacity: 1,
          });
        }
        marker.on("click", () => markerClickCb.current?.(m.id));
        marker.addTo(markerGroup);
        markerPoolRef.current.set(m.id, marker);
      } else {
        marker.setLatLng([m.latitude, m.longitude]);
        marker.setIcon(icon);
        if (tip) {
          if (marker.getTooltip()) marker.setTooltipContent(tip);
          else {
            marker.bindTooltip(tip, {
              direction: "top",
              offset: [0, -10],
              className: "bb-map-tip",
              opacity: 1,
            });
          }
        }
        if (marker.dragging) {
          if (m.draggable && interactive) marker.dragging.enable();
          else marker.dragging.disable();
        }
      }

      if (m.draggable && interactive) {
        const current = marker;
        if (!current.listens("dragend")) {
          current.on("dragend", () => {
            const ll = current.getLatLng();
            dragCb.current?.(m.id, ll.lat, ll.lng);
          });
        }
      }
    }

    for (const [id, marker] of markerPoolRef.current) {
      if (seen.has(id)) continue;
      markerGroup.removeLayer(marker);
      markerPoolRef.current.delete(id);
    }

    // Viewport — fit once per fence geometry, not on every poll.
    const bounds: LeafletNS.LatLngExpression[] = [];
    for (const c of circles) {
      // Approximate the circle's bounding box with its cardinal points.
      const dLat = (c.radiusMeters / METRES_PER_DEG_LAT) * 1.15;
      const mPerDegLng = METRES_PER_DEG_LAT * Math.max(0.05, Math.cos((c.latitude * Math.PI) / 180));
      const dLng = (c.radiusMeters / mPerDegLng) * 1.15;
      bounds.push([c.latitude + dLat, c.longitude + dLng], [c.latitude - dLat, c.longitude - dLng]);
    }
    for (const p of polygons) {
      for (const pt of p.points) bounds.push([pt.latitude, pt.longitude]);
    }
    for (const m of markers) bounds.push([m.latitude, m.longitude]);

    const targetZoom = zoom ?? zoomForRadius(circles[0]?.radiusMeters ?? 0);
    const key = fit
      ? `fit:${fitKey}`
      : `view:${center.latitude.toFixed(6)},${center.longitude.toFixed(6)}@${targetZoom}`;
    if (lastFitKeyRef.current === key) return;
    lastFitKeyRef.current = key;

    if (fit && bounds.length > 0) {
      map.fitBounds(L.latLngBounds(bounds).pad(0.25), { animate: false });
    } else {
      map.setView([center.latitude, center.longitude], targetZoom);
    }
  }, [ready, circles, polygons, markers, fit, fitKey, center.latitude, center.longitude, zoom, interactive]);

  // ── Pan/zoom to an explicit focus point (e.g. "centre on me") ───────
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !focus) return;
    map.setView([focus.latitude, focus.longitude], focus.zoom ?? map.getZoom(), { animate: true });
  }, [ready, focus]);

  if (!configured) {
    return (
      <SchematicMap
        center={center}
        markers={markers}
        circles={circles}
        polygons={polygons}
        height={height}
        className={className}
        ariaLabel={ariaLabel}
      />
    );
  }

  return (
    <div className={`bb-map relative ${className}`} style={{ height: heightValue(height) }} aria-label={ariaLabel}>
      <div ref={containerRef} className="h-full w-full rounded-xl" role="application" aria-label={ariaLabel} />
      {tilesFailed ? (
        <p className="bb-map__note bb-map__note--overlay">
          Map tiles unavailable — the geofence centre and radius are still shown. Distances are exact.
        </p>
      ) : demo ? (
        <p className="bb-map__note bb-map__note--overlay">Demo tiles · add a Geoapify key for production</p>
      ) : null}
    </div>
  );
}

function tooltipHtml(marker: MapMarker): string {
  const lines = [marker.label, ...(marker.lines ?? [])].filter(
    (line): line is string => typeof line === "string" && line.trim() !== ""
  );
  if (lines.length === 0) return "";
  return lines
    .map(
      (line, index) =>
        `<div class="${index === 0 ? "bb-map-tip__title" : "bb-map-tip__line"}">${escapeHtml(line)}</div>`
    )
    .join("");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
