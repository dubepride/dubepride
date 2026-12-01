/**
 * ============================================================================
 *  api.ts — Bridge API client with Bearer + Legacy Cookie Fallback
 * ============================================================================
 *
 *  Primary protocol (updated server):
 *    POST /api/tablet/login    -> 1-year Bearer token + station + roster
 *    GET  /api/tablet/session  -> fresh station profile + roster
 *    POST /api/tablet/clock    -> Bearer punch with timestamp + clientPunchId
 *
 *  Automatic backwards compatibility (when server returns 404 for /api/tablet/login):
 *    POST /api/auth/login      -> extract `biobridge_session` cookie
 *    GET  /api/auth/me         -> confirm station permission + branch
 *    POST /api/tablet/clock    -> explicit Cookie header + silent re-auth on 401
 */

import Constants from "expo-constants";

import { getStationDeviceIdentity } from "./device";
import type {
  RosterMember,
  StoredStationCredentials,
  TabletClockApiResponse,
  TabletClockPayload,
  TabletSession,
  TabletStationProfile,
} from "./types";

export const DEFAULT_API_URL = "https://biobridge-attendance.vercel.app";
export const DEFAULT_MOBILE_KEY = "biobridge-mobile";

const REQUEST_TIMEOUT_MS = 18_000;

function extra(): Record<string, unknown> {
  return (Constants.expoConfig?.extra ?? {}) as Record<string, unknown>;
}

function extraString(key: string): string {
  const value = extra()[key];
  return typeof value === "string" ? value.trim() : "";
}

export function normaliseApiUrl(raw: string | null | undefined): string {
  const value = (raw ?? "").trim();
  if (!value) return "";
  const withScheme = /^https?:\/\//i.test(value) ? value : `http://${value}`;
  return withScheme
    .replace(/\/+$/, "")
    .replace(/\/tablet$/i, "")
    .replace(/\/login$/i, "")
    .replace(/\/+$/, "");
}

export function configuredApiUrl(): string {
  return normaliseApiUrl(extraString("apiUrl")) || DEFAULT_API_URL;
}

export function configuredMobileKey(): string {
  return extraString("mobileKey") || DEFAULT_MOBILE_KEY;
}

export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

interface RawJsonResult<T> {
  status: number;
  ok: boolean;
  body: T | null;
  headers: Headers;
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
  attempts: number = 2
): Promise<RawJsonResult<T>> {
  let response: Response | null = null;
  let lastNetErr: unknown = null;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      response = await fetch(url, {
        ...init,
        credentials: init.credentials ?? "omit",
        signal: controller.signal,
      });
      lastNetErr = null;
      break;
    } catch (err) {
      lastNetErr = err;
      if (attempt < attempts - 1) {
        await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  if (!response) {
    throw new NetworkError(
      lastNetErr instanceof Error ? lastNetErr.message : "Bridge offline or unreachable."
    );
  }

  let text = "";
  try {
    text = await response.text();
  } catch {
    throw new NetworkError("Connection interrupted while reading bridge response.");
  }

  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }

  return {
    status: response.status,
    ok: response.ok,
    body: body as T | null,
    headers: response.headers,
  };
}

function extractSessionCookie(headers: Headers): string | null {
  const rawList: string[] = [];
  const maybeGetSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === "function") {
    rawList.push(...maybeGetSetCookie.call(headers));
  }
  const single = headers.get("set-cookie");
  if (single) rawList.push(single);

  for (const raw of rawList) {
    const match = /biobridge_session=([^;,\s]+)/.exec(raw);
    if (match?.[1]) return match[1];
  }
  return null;
}

function requestOptsForSession(session: TabletSession): {
  credentials: RequestCredentials;
  headers: Record<string, string>;
} {
  if (session.authMode === "bearer") {
    return {
      credentials: "omit",
      headers: {
        "x-mobile-key": session.mobileKey,
        Authorization: `Bearer ${session.token}`,
      },
    };
  }
  if (session.token === "cookie-jar") {
    return {
      credentials: "include",
      headers: {
        "x-mobile-key": session.mobileKey,
      },
    };
  }
  return {
    credentials: "omit",
    headers: {
      "x-mobile-key": session.mobileKey,
      Cookie: `biobridge_session=${session.token}`,
    },
  };
}

export interface TabletLoginInput {
  email: string;
  password: string;
  apiUrl: string;
  mobileKey?: string;
}

export interface TabletSignInResult {
  session: TabletSession;
  roster: RosterMember[];
}

export async function signInTablet(input: TabletLoginInput): Promise<TabletSignInResult> {
  const apiUrl = normaliseApiUrl(input.apiUrl) || configuredApiUrl();
  const mobileKey = input.mobileKey || configuredMobileKey();
  const hw = await getStationDeviceIdentity();
  const email = input.email.trim();
  const password = input.password;

  const primary = await requestJson<{
    ok: boolean;
    token?: string;
    expiresAt?: number;
    station?: TabletStationProfile;
    roster?: RosterMember[];
    error?: string;
  }>(`${apiUrl}/api/tablet/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-mobile-key": mobileKey,
    },
    body: JSON.stringify({
      email,
      password,
      deviceId: hw.deviceId,
      deviceName: hw.deviceName,
    }),
  });

  // Legacy proxy.ts deployments without /api/tablet/login in PUBLIC_PATHS
  // answer 401 "Unauthorized — sign in at /login." instead of 404.
  const needsLegacyFallback =
    primary.status === 404 ||
    primary.status === 405 ||
    (primary.status === 401 && /sign in at \/login/i.test(primary.body?.error ?? ""));

  if (!needsLegacyFallback) {
    if (!primary.ok || !primary.body?.ok || !primary.body.token || !primary.body.station) {
      throw new HttpError(
        primary.status,
        primary.body?.error ?? "Invalid Work Tablet email or password."
      );
    }

    return {
      session: {
        authMode: "bearer",
        token: primary.body.token,
        expiresAt: primary.body.expiresAt ?? null,
        station: primary.body.station,
        apiUrl,
        mobileKey,
        deviceId: hw.deviceId,
        deviceName: hw.deviceName,
        signedInAt: Date.now(),
      },
      roster: Array.isArray(primary.body.roster) ? primary.body.roster : [],
    };
  }

  // Fallback for live servers predating /api/tablet/login: exchange cookie via /api/auth/login.
  const legacyLogin = await requestJson<{
    ok: boolean;
    error?: string;
  }>(`${apiUrl}/api/auth/login`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  if (!legacyLogin.ok || !legacyLogin.body?.ok) {
    throw new HttpError(
      legacyLogin.status,
      legacyLogin.body?.error ?? "Invalid Work Tablet email or password."
    );
  }

  const cookieToken = extractSessionCookie(legacyLogin.headers);
  const meHeaders: Record<string, string> = { "Cache-Control": "no-cache" };
  if (cookieToken) {
    meHeaders.Cookie = `biobridge_session=${cookieToken}`;
  }

  const meRes = await requestJson<{
    ok: boolean;
    account?: {
      accountId: number;
      name: string;
      email: string;
      levelName: string;
      branchId: number | null;
      branchName: string | null;
    };
    permissions?: Record<string, boolean>;
    error?: string;
  }>(`${apiUrl}/api/auth/me`, {
    method: "GET",
    credentials: cookieToken ? "omit" : "include",
    headers: meHeaders,
  });

  if (!meRes.ok || !meRes.body?.ok || !meRes.body.account) {
    throw new HttpError(
      meRes.status,
      meRes.body?.error ?? "Unable to load Work Tablet profile."
    );
  }

  const perms = meRes.body.permissions ?? {};
  if (perms.can_view_tablet_station !== true && perms.can_view_dashboard !== true) {
    throw new HttpError(
      403,
      "This account does not have permission to operate a Work Tablet Station."
    );
  }

  return {
    session: {
      authMode: "cookie",
      token: cookieToken ?? "cookie-jar",
      expiresAt: Date.now() + 12 * 60 * 60 * 1000,
      station: meRes.body.account,
      apiUrl,
      mobileKey,
      deviceId: hw.deviceId,
      deviceName: hw.deviceName,
      signedInAt: Date.now(),
    },
    roster: [],
  };
}

export async function refreshStationSession(
  session: TabletSession,
  creds: StoredStationCredentials | null
): Promise<{ session: TabletSession; roster: RosterMember[] | null }> {
  const runGet = async (active: TabletSession) => {
    const reqOpts = requestOptsForSession(active);
    if (active.authMode === "bearer") {
      const res = await requestJson<{
        ok: boolean;
        station?: TabletStationProfile;
        roster?: RosterMember[];
        error?: string;
      }>(`${active.apiUrl}/api/tablet/session?_t=${Date.now()}`, {
        method: "GET",
        credentials: reqOpts.credentials,
        headers: {
          ...reqOpts.headers,
          "Cache-Control": "no-cache",
        },
      });
      return { kind: "bearer" as const, res };
    }

    const me = await requestJson<{
      ok: boolean;
      account?: TabletStationProfile;
      permissions?: Record<string, boolean>;
      error?: string;
    }>(`${active.apiUrl}/api/auth/me?_t=${Date.now()}`, {
      method: "GET",
      credentials: reqOpts.credentials,
      headers: {
        ...reqOpts.headers,
        "Cache-Control": "no-cache",
      },
    });
    return { kind: "cookie" as const, res: me };
  };

  let active = session;
  let attempt = await runGet(active);

  if (attempt.res.status === 401 && creds) {
    const refreshed = await signInTablet({
      email: creds.email,
      password: creds.password,
      apiUrl: active.apiUrl,
      mobileKey: active.mobileKey,
    });
    active = refreshed.session;
    if (refreshed.roster.length > 0) {
      return { session: active, roster: refreshed.roster };
    }
    attempt = await runGet(active);
  }

  if (!attempt.res.ok || !attempt.res.body?.ok) {
    throw new HttpError(
      attempt.res.status,
      attempt.res.body?.error ?? "Could not refresh tablet station state."
    );
  }

  if (attempt.kind === "bearer") {
    const body = attempt.res.body;
    return {
      session: body.station ? { ...active, station: body.station } : active,
      roster: Array.isArray(body.roster) ? body.roster : null,
    };
  }

  const meBody = attempt.res.body;
  return {
    session: meBody.account ? { ...active, station: meBody.account } : active,
    roster: null,
  };
}

export async function submitTabletPunch(
  session: TabletSession,
  creds: StoredStationCredentials | null,
  payload: TabletClockPayload
): Promise<{
  response: TabletClockApiResponse;
  updatedSession: TabletSession | null;
}> {
  let active = session;
  let updatedSession: TabletSession | null = null;

  const sendOnce = async (current: TabletSession) => {
    const reqOpts = requestOptsForSession(current);
    return requestJson<TabletClockApiResponse>(`${current.apiUrl}/api/tablet/clock`, {
      method: "POST",
      credentials: reqOpts.credentials,
      headers: {
        "Content-Type": "application/json",
        ...reqOpts.headers,
      },
      body: JSON.stringify(payload),
    });
  };

  let res = await sendOnce(active);

  if (res.status === 401 && creds) {
    const refreshed = await signInTablet({
      email: creds.email,
      password: creds.password,
      apiUrl: active.apiUrl,
      mobileKey: active.mobileKey,
    });
    active = refreshed.session;
    updatedSession = active;
    res = await sendOnce(active);
  }

  if (res.status >= 500) {
    throw new NetworkError(res.body?.error ?? `Bridge temporarily unavailable (${res.status}).`);
  }

  if (!res.ok || !res.body?.ok || !res.body.punch) {
    throw new HttpError(res.status, res.body?.error ?? "Unable to record attendance punch.");
  }

  return {
    response: res.body,
    updatedSession,
  };
}

export async function verifyStationPassword(
  session: TabletSession,
  creds: StoredStationCredentials | null,
  candidatePassword: string
): Promise<{ valid: boolean; reason?: string }> {
  const candidate = candidatePassword;
  if (creds && candidate === creds.password) {
    return { valid: true };
  }

  // Fallback online verification when password differs from cached credential or creds absent.
  try {
    await signInTablet({
      email: session.station.email,
      password: candidate,
      apiUrl: session.apiUrl,
      mobileKey: session.mobileKey,
    });
    return { valid: true };
  } catch (err) {
    if (err instanceof HttpError) {
      return { valid: false, reason: "Incorrect Work Tablet or Admin password." };
    }
    return {
      valid: false,
      reason: creds
        ? "Incorrect password."
        : "Cannot verify password while offline.",
    };
  }
}
