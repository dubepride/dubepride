/**
 * ============================================================================
 *  POST /api/tablet/login — Persistent Kiosk Login for BioBridge Tablet App
 * ============================================================================
 *
 *  Exchanges a Work Tablet / Admin System Account email + password (plus the
 *  shared `x-mobile-key` header) for a long-lived HMAC Bearer token scoped
 *  strictly to `/api/tablet/*` routes, along with station metadata and an
 *  active employee roster snapshot for offline punch confirmation.
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  forbiddenResponse,
  loadTabletStationRoster,
  verifyTabletStationCredentials,
} from "@/lib/auth";
import { resolveAccount } from "@/lib/db";
import { hasValidMobileKey } from "@/lib/mobile";
import {
  createSessionToken,
  loginThrottled,
  registerLoginFailure,
  resetLoginThrottle,
  TABLET_SESSION_TTL_MS,
} from "@/lib/session";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: NextRequest): Promise<Response> {
  if (!hasValidMobileKey(request)) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized — invalid mobile client key." },
      { status: 401, headers: NO_STORE }
    );
  }

  if (loginThrottled()) {
    return NextResponse.json(
      { ok: false, error: "Too many failed attempts — try again in 10 minutes." },
      { status: 429, headers: NO_STORE }
    );
  }

  let email = "";
  let password = "";
  try {
    const body = (await request.json()) as { email?: unknown; password?: unknown };
    email = typeof body?.email === "string" ? body.email : "";
    password = typeof body?.password === "string" ? body.password : "";
  } catch {
    email = "";
    password = "";
  }

  const account = await verifyTabletStationCredentials(email, password);
  if (!account) {
    registerLoginFailure();
    return NextResponse.json(
      { ok: false, error: "Invalid email or password for Work Tablet Station." },
      { status: 401, headers: NO_STORE }
    );
  }

  const resolved = await resolveAccount(account);
  if (
    resolved.permissions.can_view_tablet_station !== true &&
    resolved.permissions.can_view_dashboard !== true
  ) {
    return forbiddenResponse(
      "This account does not have permission to operate a Work Tablet Station."
    );
  }

  resetLoginThrottle();

  const { token, expiresAt } = createSessionToken(
    {
      accountId: resolved.accountId,
      name: resolved.name,
      email: resolved.email,
      levelName: resolved.levelName,
    },
    { ttlMs: TABLET_SESSION_TTL_MS, kind: "tablet" }
  );

  const roster = await loadTabletStationRoster();

  return NextResponse.json(
    {
      ok: true,
      token,
      expiresAt,
      station: {
        accountId: resolved.accountId,
        name: resolved.name,
        email: resolved.email,
        levelName: resolved.levelName,
        branchId: resolved.branchId,
        branchName: resolved.branchName,
      },
      roster,
      serverTime: Date.now(),
    },
    { headers: NO_STORE }
  );
}
