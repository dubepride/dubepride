/**
 * ============================================================================
 *  GET /api/tablet/session — Refresh Station Profile & Active Employee Roster
 * ============================================================================
 *
 *  Polled periodically by mounted Work Tablets so branch assignments, station
 *  account names, and active employee rosters stay up to date for offline use.
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { loadTabletStationRoster, requireTabletAccount } from "@/lib/auth";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest): Promise<Response> {
  const auth = await requireTabletAccount(request);
  if ("response" in auth) return auth.response;

  const { account } = auth;
  const roster = await loadTabletStationRoster();

  return NextResponse.json(
    {
      ok: true,
      station: {
        accountId: account.accountId,
        name: account.name,
        email: account.email,
        levelName: account.levelName,
        branchId: account.branchId,
        branchName: account.branchName,
      },
      roster,
      serverTime: Date.now(),
    },
    { headers: NO_STORE }
  );
}
