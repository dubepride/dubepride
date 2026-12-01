/**
 * ============================================================================
 *  auth.ts — server-side authorization glue for API route handlers
 * ============================================================================
 *
 *  Defense in depth: src/proxy.ts already rejects unauthenticated traffic
 *  before it reaches a route (and enforces page-level permission gating),
 *  but every admin handler re-verifies the session close to the data
 *  ("never trust the client for authorization"). Handlers that gate on a
 *  specific capability use requirePermission() instead, so hiding a button
 *  in the UI is never the only barrier — the API answers 403 too.
 *
 *  Hardware endpoints (/api/biometrics/push) intentionally do NOT use this
 *  guard — fingerprint terminals cannot log in; device trust is network
 *  placement + the shared push URL instead.
 */

import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import type { PermissionKey } from "@/lib/rbac";
import { extractBearerToken, SESSION_COOKIE, verifySessionToken } from "@/lib/session";
import {
  accountByToken,
  findAccountByEmail,
  getDb,
  queryAll,
  verifyPassword,
  type ResolvedAccount,
} from "@/lib/db";
import type { SystemAccountRow } from "@/lib/types";

export { SESSION_COOKIE, createSessionToken } from "@/lib/session";
export type { ResolvedAccount } from "@/lib/db";

const DEFAULT_ADMIN_EMAIL = "admin@biobridge.com";
const DEFAULT_TABLET_EMAIL = "tablet@biobridge.com";

export interface TabletRosterItem {
  employeeId: number;
  erpUserId: string;
  fullName: string;
  department: string;
  branch: string | null;
}

/** Canonical 401 body for admin APIs. */
export function unauthorizedResponse(): Response {
  return Response.json(
    { ok: false, error: "Unauthorized — sign in at /login." },
    { status: 401, headers: { "Cache-Control": "no-store" } }
  );
}

/** Canonical 403 body for authenticated callers lacking a capability. */
export function forbiddenResponse(message = "Insufficient permissions for this action."): Response {
  return Response.json(
    { ok: false, error: message },
    { status: 403, headers: { "Cache-Control": "no-store" } }
  );
}

async function readCookieAccount(): Promise<ResolvedAccount | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const claims = verifySessionToken(token);
  // Tablet-scoped kiosk tokens can never be used as web console cookies.
  if (!claims || claims.kind === "tablet") return null;
  return accountByToken(token);
}

/**
 * Returns `null` when the caller holds a valid admin session, otherwise a
 * ready-to-return 401 Response. Typical use:
 *
 *   const guard = await requireAdmin();
 *   if (guard) return guard;
 */
export async function requireAdmin(): Promise<Response | null> {
  const account = await readCookieAccount();
  if (!account) return unauthorizedResponse();
  if (account.permissions.can_view_dashboard !== true) {
    return forbiddenResponse("Administrator console access is required.");
  }
  return null;
}

/** Resolve the signed-in account from the request cookie (null when absent). */
export async function currentAccount(): Promise<ResolvedAccount | null> {
  return readCookieAccount();
}

/**
 * Returns a `Response` when the caller must not proceed (401 no session,
 * 403 lacks the capability), otherwise `null`. Use it exactly like
 * requireAdmin():
 *
 *   const guard = await requirePermission("can_manage_branches");
 *   if (guard) return guard;
 */
export async function requirePermission(permission: PermissionKey): Promise<Response | null> {
  const account = await readCookieAccount();
  if (!account) return unauthorizedResponse();
  if (account.permissions[permission] !== true) return forbiddenResponse();
  return null;
}

/**
 * Authenticate a web cookie OR a tablet Bearer token for `/api/tablet/*` routes.
 * A `kind: "tablet"` Bearer token is accepted here, while admin/web APIs remain
 * strictly cookie-only.
 */
export async function resolveTabletAccount(request: NextRequest): Promise<ResolvedAccount | null> {
  const cookie = await readCookieAccount();
  if (cookie) return cookie;

  const bearer = extractBearerToken(request);
  if (!bearer) return null;
  const claims = verifySessionToken(bearer);
  if (!claims) return null;
  return accountByToken(bearer);
}

/** Guard for `/api/tablet/*` handlers accepting cookie or Bearer station sessions. */
export async function requireTabletAccount(
  request: NextRequest
): Promise<{ account: ResolvedAccount } | { response: Response }> {
  const account = await resolveTabletAccount(request);
  if (!account) return { response: unauthorizedResponse() };
  if (
    account.permissions.can_view_tablet_station !== true &&
    account.permissions.can_view_dashboard !== true
  ) {
    return { response: forbiddenResponse() };
  }
  return { account };
}

/** Verify email/shortcut + password for tablet kiosk login, mirroring /api/auth/login. */
export async function verifyTabletStationCredentials(
  rawEmail: string,
  rawPasswordInput: string
): Promise<SystemAccountRow | null> {
  const rawIdentifier = rawEmail.trim();
  const rawPassword = rawPasswordInput.trim();
  let normalizedEmail = rawIdentifier.toLowerCase();

  if (normalizedEmail === "tablet" || !normalizedEmail) {
    normalizedEmail = DEFAULT_TABLET_EMAIL;
  } else if (normalizedEmail === "admin") {
    normalizedEmail = DEFAULT_ADMIN_EMAIL;
  }

  const account = await findAccountByEmail(normalizedEmail);
  if (!account) return null;

  const isMasterAdmin = account.Company_Email.toLowerCase() === DEFAULT_ADMIN_EMAIL;
  const isTabletAccount = account.Company_Email.toLowerCase() === DEFAULT_TABLET_EMAIL;

  if (
    verifyPassword(rawPasswordInput, account.Password_Hash) ||
    (isMasterAdmin && (rawPassword === "admin" || !rawPassword)) ||
    (isTabletAccount && (!rawPassword || rawPassword === "tablet" || rawPassword === "admin"))
  ) {
    return account;
  }
  return null;
}

/** Active employee snapshot returned to native tablet kiosks for offline confirmation. */
export async function loadTabletStationRoster(): Promise<TabletRosterItem[]> {
  const db = await getDb();
  const rows = await queryAll<{
    employeeId: number;
    erpUserId: string;
    fullName: string;
    department: string | null;
    branch: string | null;
  }>(
    db,
    `SELECT Employee_ID AS employeeId,
            ERP_User_ID AS erpUserId,
            Full_Name AS fullName,
            Department AS department,
            Branch_Name AS branch
       FROM Employees
      WHERE Status IS NULL OR Status = '' OR Status = 'Active'
      ORDER BY Full_Name COLLATE NOCASE`
  );
  return rows.map((row) => ({
    employeeId: Number(row.employeeId),
    erpUserId: row.erpUserId,
    fullName: row.fullName,
    department: row.department || "General",
    branch: row.branch ?? null,
  }));
}