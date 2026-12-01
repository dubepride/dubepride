/**
 * ============================================================================
 *  session.tsx — Persistent Kiosk Session, Roster Cache & Sign-Out Lock
 * ============================================================================
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AppState } from "react-native";

import {
  configuredApiUrl,
  configuredMobileKey,
  HttpError,
  normaliseApiUrl,
  refreshStationSession,
  signInTablet,
  verifyStationPassword,
} from "./api";
import { getStationDeviceIdentity } from "./device";
import {
  readRoster,
  readSavedApiUrl,
  readStationCredentials,
  readTabletSession,
  writeRoster,
  writeSavedApiUrl,
  writeStationCredentials,
  writeTabletSession,
} from "./storage";
import type {
  RosterMember,
  StoredStationCredentials,
  TabletSession,
} from "./types";

export type TabletAuthStatus = "restoring" | "signed-in" | "signed-out";

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

interface TabletAuthContextValue {
  status: TabletAuthStatus;
  session: TabletSession | null;
  credentials: StoredStationCredentials | null;
  roster: RosterMember[];
  initialApiUrl: string;
  deviceId: string | null;
  deviceName: string | null;
  signIn: (input: {
    email: string;
    password: string;
    apiUrl: string;
  }) => Promise<{ ok: boolean; error: string | null }>;
  signOutWithPassword: (
    password: string
  ) => Promise<{ ok: boolean; error: string | null }>;
  updateActiveSession: (next: TabletSession) => Promise<void>;
  refreshStation: () => Promise<void>;
  findRosterEmployee: (ref: string) => RosterMember | null;
}

const TabletAuthContext = createContext<TabletAuthContextValue | null>(null);

function matchEmployeeRef(roster: RosterMember[], rawRef: string): RosterMember | null {
  const clean = rawRef.trim();
  if (!clean) return null;
  const upper = clean.toUpperCase();
  const digits = clean.replace(/\D+/g, "");

  for (const member of roster) {
    const erpUpper = member.erpUserId.trim().toUpperCase();
    const idStr = String(member.employeeId);
    if (erpUpper === upper || idStr === clean) return member;
  }
  if (digits) {
    for (const member of roster) {
      const erpDigits = member.erpUserId.replace(/\D+/g, "");
      if (erpDigits === digits || String(member.employeeId) === digits) {
        return member;
      }
    }
  }
  return null;
}

export function TabletAuthProvider({
  children,
}: {
  children: ReactNode;
}): React.ReactElement {
  const [status, setStatus] = useState<TabletAuthStatus>("restoring");
  const [session, setSession] = useState<TabletSession | null>(null);
  const [credentials, setCredentials] = useState<StoredStationCredentials | null>(null);
  const [roster, setRoster] = useState<RosterMember[]>([]);
  const [initialApiUrl, setInitialApiUrl] = useState<string>(() => configuredApiUrl());
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [deviceName, setDeviceName] = useState<string | null>(null);

  const sessionRef = useRef(session);
  const credsRef = useRef(credentials);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    credsRef.current = credentials;
  }, [credentials]);

  const updateActiveSession = useCallback(async (next: TabletSession): Promise<void> => {
    sessionRef.current = next;
    setSession(next);
    await writeTabletSession(next);
  }, []);

  const refreshStation = useCallback(async (): Promise<void> => {
    const active = sessionRef.current;
    if (!active) return;
    try {
      const result = await refreshStationSession(active, credsRef.current);
      if (JSON.stringify(result.session) !== JSON.stringify(active)) {
        await updateActiveSession(result.session);
      }
      if (result.roster && result.roster.length >= 0) {
        setRoster(result.roster);
        await writeRoster(result.roster);
      }
    } catch {
      // Preserve offline cached station state and roster.
    }
  }, [updateActiveSession]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const hw = await getStationDeviceIdentity();
      if (!cancelled) {
        setDeviceId(hw.deviceId);
        setDeviceName(hw.deviceName);
      }

      const [savedUrl, restoredSession, restoredCreds, restoredRoster] = await Promise.all([
        readSavedApiUrl(),
        readTabletSession(),
        readStationCredentials(),
        readRoster(),
      ]);

      if (cancelled) return;
      if (savedUrl && !savedUrl.includes("10.0.2.2")) {
        setInitialApiUrl(savedUrl);
      }
      if (restoredCreds) setCredentials(restoredCreds);
      if (restoredRoster.length > 0) setRoster(restoredRoster);

      if (restoredSession) {
        sessionRef.current = restoredSession;
        credsRef.current = restoredCreds;
        setSession(restoredSession);
        setStatus("signed-in");
        void refreshStation();
      } else {
        setStatus("signed-out");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshStation]);

  useEffect(() => {
    if (status !== "signed-in") return;
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void refreshStation();
      }
    });
    const timer = setInterval(() => {
      void refreshStation();
    }, REFRESH_INTERVAL_MS);
    return () => {
      sub.remove();
      clearInterval(timer);
    };
  }, [status, refreshStation]);

  const signIn = useCallback(
    async (input: {
      email: string;
      password: string;
      apiUrl: string;
    }): Promise<{ ok: boolean; error: string | null }> => {
      const base = normaliseApiUrl(input.apiUrl) || configuredApiUrl();
      const mobileKey = configuredMobileKey();
      const email = input.email.trim() || "tablet@biobridge.com";
      const password = input.password;

      try {
        const result = await signInTablet({
          email,
          password,
          apiUrl: base,
          mobileKey,
        });

        const nextCreds: StoredStationCredentials = {
          email: result.session.station.email || email,
          password,
          apiUrl: base,
        };

        await Promise.all([
          writeSavedApiUrl(base),
          writeTabletSession(result.session),
          writeStationCredentials(nextCreds),
          writeRoster(result.roster),
        ]);

        setInitialApiUrl(base);
        sessionRef.current = result.session;
        credsRef.current = nextCreds;
        setSession(result.session);
        setCredentials(nextCreds);
        setRoster(result.roster);
        setStatus("signed-in");
        return { ok: true, error: null };
      } catch (err) {
        if (err instanceof HttpError) {
          return { ok: false, error: err.message };
        }
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : "Could not connect to BioBridge server. Check Bridge URL and Wi-Fi.",
        };
      }
    },
    []
  );

  const signOutWithPassword = useCallback(
    async (password: string): Promise<{ ok: boolean; error: string | null }> => {
      const active = sessionRef.current;
      if (!active) {
        setStatus("signed-out");
        return { ok: true, error: null };
      }

      const check = await verifyStationPassword(active, credsRef.current, password);
      if (!check.valid) {
        return { ok: false, error: check.reason ?? "Incorrect password." };
      }

      await Promise.all([
        writeTabletSession(null),
        writeStationCredentials(null),
      ]);

      sessionRef.current = null;
      credsRef.current = null;
      setSession(null);
      setCredentials(null);
      setRoster([]);
      setStatus("signed-out");
      return { ok: true, error: null };
    },
    []
  );

  const findRosterEmployee = useCallback(
    (ref: string): RosterMember | null => matchEmployeeRef(roster, ref),
    [roster]
  );

  const value = useMemo<TabletAuthContextValue>(
    () => ({
      status,
      session,
      credentials,
      roster,
      initialApiUrl,
      deviceId,
      deviceName,
      signIn,
      signOutWithPassword,
      updateActiveSession,
      refreshStation,
      findRosterEmployee,
    }),
    [
      status,
      session,
      credentials,
      roster,
      initialApiUrl,
      deviceId,
      deviceName,
      signIn,
      signOutWithPassword,
      updateActiveSession,
      refreshStation,
      findRosterEmployee,
    ]
  );

  return <TabletAuthContext.Provider value={value}>{children}</TabletAuthContext.Provider>;
}

export function useTabletAuth(): TabletAuthContextValue {
  const ctx = useContext(TabletAuthContext);
  if (!ctx) throw new Error("useTabletAuth must be used inside TabletAuthProvider");
  return ctx;
}
