import { test } from "node:test";
import assert from "node:assert/strict";

import {
  circleAreaSqMeters,
  clampCornerCount,
  compareCircleVsPolygon,
  DEFAULT_CORNER_COUNT,
  distancePointToPolygonEdgeMeters,
  evaluatePolygonFence,
  generateRegularPolygon,
  hasSelfIntersection,
  isPointInPolygon,
  polygonAreaSqMeters,
  polygonPerimeterAndEdges,
  sortVerticesClockwise,
  type GeoVertex,
} from "../src/lib/polygon-geofence.ts";

const BELMONT_CENTER = { latitude: -20.1725, longitude: 28.5752 };

test("clampCornerCount enforces 4..8 corner range and defaults to pentagon (5)", () => {
  assert.equal(DEFAULT_CORNER_COUNT, 5);
  assert.equal(clampCornerCount(NaN), 5);
  assert.equal(clampCornerCount(2), 4);
  assert.equal(clampCornerCount(5), 5);
  assert.equal(clampCornerCount(12), 8);
});

test("generateRegularPolygon seeds equidistant corners in clockwise order", () => {
  const pentagon = generateRegularPolygon(BELMONT_CENTER.latitude, BELMONT_CENTER.longitude, 5, 60);
  assert.equal(pentagon.length, 5);
  assert.equal(hasSelfIntersection(pentagon), false);
  assert.equal(isPointInPolygon(BELMONT_CENTER.latitude, BELMONT_CENTER.longitude, pentagon), true);

  // Regular pentagon area at R = 60 m: 5/2 * R^2 * sin(72°) ≈ 8560 m²
  const area = polygonAreaSqMeters(pentagon);
  assert.ok(area > 8300 && area < 8800, `expected ~8560 m², got ${area}`);

  // All perimeter edges should have matching lengths (~70.5 m for R=60 pentagon)
  const { edges, perimeterMeters } = polygonPerimeterAndEdges(pentagon);
  assert.equal(edges.length, 5);
  assert.ok(perimeterMeters > 340 && perimeterMeters < 365, `perimeter ${perimeterMeters}`);
});

test("isPointInPolygon accurately classifies interior, exterior, and boundary points", () => {
  // Asymmetric elongated rectangle/yard (~120m E-W by ~40m N-S + chamfered 5th gate corner)
  const branchYard: GeoVertex[] = [
    { latitude: -20.17232, longitude: 28.57463 }, // NW
    { latitude: -20.17232, longitude: 28.57577 }, // NE
    { latitude: -20.1725, longitude: 28.57586 },  // E gate protrusion
    { latitude: -20.17268, longitude: 28.57577 }, // SE
    { latitude: -20.17268, longitude: 28.57463 }, // SW
  ];

  assert.equal(isPointInPolygon(-20.1725, 28.5752, branchYard), true);
  // Deep inside western corner (~55m West of center, well inside 120m-wide yard)
  assert.equal(isPointInPolygon(-20.17245, 28.57472, branchYard), true);
  // Across the street north (~30m North of center -> outside +/-20m N-S edge)
  assert.equal(isPointInPolygon(-20.1722, 28.5752, branchYard), false);
  // Point on boundary edge counts inside
  assert.equal(isPointInPolygon(-20.17232, 28.5752, branchYard), true);
  // Fewer than 3 vertices never matches
  assert.equal(isPointInPolygon(-20.1725, 28.5752, branchYard.slice(0, 2)), false);
});

test("isPointInPolygon handles concave L-shaped 6-corner yards properly", () => {
  const lShapedYard: GeoVertex[] = [
    { latitude: -20.1722, longitude: 28.5748 }, // 1: Top-left
    { latitude: -20.1722, longitude: 28.5752 }, // 2: Top-mid
    { latitude: -20.1725, longitude: 28.5752 }, // 3: Inner L notch
    { latitude: -20.1725, longitude: 28.5756 }, // 4: Right wing inner
    { latitude: -20.1728, longitude: 28.5756 }, // 5: Bottom-right
    { latitude: -20.1728, longitude: 28.5748 }, // 6: Bottom-left
  ];

  assert.equal(hasSelfIntersection(lShapedYard), false);
  // Inside vertical stem
  assert.equal(isPointInPolygon(-20.1724, 28.5750, lShapedYard), true);
  // Inside bottom-right wing
  assert.equal(isPointInPolygon(-20.17265, 28.57545, lShapedYard), true);
  // Inside concave notch (NE quadrant empty parking lot -> MUST be outside)
  assert.equal(isPointInPolygon(-20.17235, 28.57545, lShapedYard), false);
});

test("hasSelfIntersection detects twisted bowties and sortVerticesClockwise repairs them", () => {
  const pentagon = generateRegularPolygon(BELMONT_CENTER.latitude, BELMONT_CENTER.longitude, 5, 50);
  // Swap vertices 1 and 3 so edges cross into a star/bowtie
  const twisted: GeoVertex[] = [pentagon[0], pentagon[3], pentagon[2], pentagon[1], pentagon[4]];
  assert.equal(hasSelfIntersection(twisted), true);

  const untwisted = sortVerticesClockwise(twisted);
  assert.equal(hasSelfIntersection(untwisted), false);
  assert.equal(isPointInPolygon(BELMONT_CENTER.latitude, BELMONT_CENTER.longitude, untwisted), true);
});

test("evaluatePolygonFence & compareCircleVsPolygon show where pentagon beats a circle", () => {
  // Tight 35m circle around center vs elongated 120m x 36m strip pentagon (~60m east-west corners)
  const yardPentagon: GeoVertex[] = [
    { latitude: -20.17235, longitude: 28.57463 },
    { latitude: -20.17235, longitude: 28.57577 },
    { latitude: -20.1725, longitude: 28.57584 },
    { latitude: -20.17265, longitude: 28.57577 },
    { latitude: -20.17265, longitude: 28.57463 },
  ];
  const circle = { latitude: BELMONT_CENTER.latitude, longitude: BELMONT_CENTER.longitude, radiusMeters: 35 };

  // Case A: Employee inside far western warehouse bay (~48m from center -> Circle REJECTS, Pentagon ACCEPTS)
  const bayWorker = { latitude: -20.1725, longitude: 28.57474 };
  const cmpInsideBay = compareCircleVsPolygon({
    pointLat: bayWorker.latitude,
    pointLng: bayWorker.longitude,
    vertices: yardPentagon,
    circle,
  });
  assert.ok(cmpInsideBay);
  assert.equal(cmpInsideBay.polygon.inside, true);
  assert.equal(cmpInsideBay.circle?.inside, false);
  assert.equal(cmpInsideBay.verdictMatch, false);

  // Case B: Pedestrian on street just north (~28m from center -> Circle ACCEPTS, Pentagon REJECTS)
  const streetPedestrian = { latitude: -20.17225, longitude: 28.5752 };
  const cmpStreet = compareCircleVsPolygon({
    pointLat: streetPedestrian.latitude,
    pointLng: streetPedestrian.longitude,
    vertices: yardPentagon,
    circle,
  });
  assert.ok(cmpStreet);
  assert.equal(cmpStreet.polygon.inside, false);
  assert.equal(cmpStreet.circle?.inside, true);
  assert.equal(cmpStreet.verdictMatch, false);
  assert.ok(cmpStreet.polygon.nearestEdgeMeters > 8 && cmpStreet.polygon.nearestEdgeMeters < 15);

  assert.ok(circleAreaSqMeters(35) > 3800 && circleAreaSqMeters(35) < 3900);
});

test("distancePointToPolygonEdgeMeters returns 0 on boundary and positive away from edges", () => {
  const quad = generateRegularPolygon(0, 0, 4, 100);
  const edgeMidLat = (quad[0].latitude + quad[1].latitude) / 2;
  const edgeMidLng = (quad[0].longitude + quad[1].longitude) / 2;

  const onEdge = distancePointToPolygonEdgeMeters(edgeMidLat, edgeMidLng, quad);
  assert.ok(onEdge.distanceMeters < 0.05, `expected ~0m on edge, got ${onEdge.distanceMeters}`);

  const atCenter = evaluatePolygonFence(0, 0, quad);
  assert.ok(atCenter);
  assert.equal(atCenter.inside, true);
  // Distance from center to edge of inscribed R=100 square is 100 / sqrt(2) ≈ 70.71 m
  assert.ok(
    atCenter.nearestEdgeMeters > 69 && atCenter.nearestEdgeMeters < 72,
    `expected ~70.7m, got ${atCenter.nearestEdgeMeters}`
  );
});
