import test from "node:test";
import assert from "node:assert/strict";

import {
  clampOfflinePunchTimestamp,
  createSessionToken,
  extractBearerToken,
  SESSION_TTL_MS,
  TABLET_SESSION_TTL_MS,
  verifySessionToken,
} from "../src/lib/session.ts";

test("createSessionToken issues a 1-year tablet token and preserves claims", () => {
  const before = Date.now();
  const { token, expiresAt } = createSessionToken(
    {
      accountId: 6,
      name: "Work Tablet",
      email: "tablet@biobridge.com",
      levelName: "Tablet Station",
    },
    { ttlMs: TABLET_SESSION_TTL_MS, kind: "tablet" }
  );
  const after = Date.now();

  assert.ok(expiresAt >= before + TABLET_SESSION_TTL_MS - 100);
  assert.ok(expiresAt <= after + TABLET_SESSION_TTL_MS + 100);

  const verified = verifySessionToken(token);
  assert.ok(verified);
  assert.equal(verified.sub, "6");
  assert.equal(verified.name, "Work Tablet");
  assert.equal(verified.email, "tablet@biobridge.com");
  assert.equal(verified.level, "Tablet Station");
  assert.equal(verified.kind, "tablet");
  assert.equal(verified.exp, expiresAt);
});

test("createSessionToken defaults to standard web TTL without tablet kind", () => {
  const before = Date.now();
  const { token, expiresAt } = createSessionToken({
    accountId: 1,
    name: "Bridge Admin",
    email: "admin@biobridge.com",
    levelName: "IT Administrator",
  });

  assert.ok(expiresAt >= before + SESSION_TTL_MS - 100);
  const verified = verifySessionToken(token);
  assert.ok(verified);
  assert.equal(verified.kind, undefined);
});

test("verifySessionToken rejects tampered or malformed tokens", () => {
  const { token } = createSessionToken(
    {
      accountId: 6,
      name: "Work Tablet",
      email: "tablet@biobridge.com",
      levelName: "Tablet Station",
    },
    { ttlMs: TABLET_SESSION_TTL_MS, kind: "tablet" }
  );

  const [claims, sig] = token.split(".");
  assert.equal(verifySessionToken(`${claims}x.${sig}`), null);
  assert.equal(verifySessionToken(`${claims}.${sig.slice(0, -2)}AA`), null);
  assert.equal(verifySessionToken("not-a-token"), null);
});

test("extractBearerToken parses case-insensitive Authorization headers", () => {
  const req1 = new Request("https://example.com/api/tablet/clock", {
    headers: { Authorization: "Bearer abc.def" },
  });
  assert.equal(extractBearerToken(req1), "abc.def");

  const req2 = new Request("https://example.com/api/tablet/clock", {
    headers: { authorization: "bearer   xyz.123  " },
  });
  assert.equal(extractBearerToken(req2), "xyz.123");

  const req3 = new Request("https://example.com/api/tablet/clock", {
    headers: { Authorization: "Basic dXNlcjpwYXNz" },
  });
  assert.equal(extractBearerToken(req3), null);

  const req4 = new Request("https://example.com/api/tablet/clock");
  assert.equal(extractBearerToken(req4), null);
});

test("clampOfflinePunchTimestamp preserves valid offline timestamps and rejects extremes", () => {
  const now = 1_795_400_000_000;
  const twoHoursAgo = now - 2 * 60 * 60 * 1000;
  const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;
  const thirtyOneDaysAgo = now - 31 * 24 * 60 * 60 * 1000;
  const tenMinutesFuture = now + 10 * 60 * 1000;

  assert.equal(clampOfflinePunchTimestamp(twoHoursAgo, now), twoHoursAgo);
  assert.equal(clampOfflinePunchTimestamp(tenDaysAgo, now), tenDaysAgo);
  assert.equal(clampOfflinePunchTimestamp(now + 60_000, now), now + 60_000);
  assert.equal(clampOfflinePunchTimestamp(thirtyOneDaysAgo, now), now);
  assert.equal(clampOfflinePunchTimestamp(tenMinutesFuture, now), now);
  assert.equal(clampOfflinePunchTimestamp("not-a-number", now), now);
  assert.equal(clampOfflinePunchTimestamp(undefined, now), now);
});
