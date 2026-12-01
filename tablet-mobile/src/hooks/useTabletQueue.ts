/**
 * ============================================================================
 *  useTabletQueue.ts — Live Connectivity + Automatic FIFO Offline Sync
 * ============================================================================
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import * as Network from "expo-network";

import { HttpError, NetworkError, submitTabletPunch } from "@/lib/api";
import {
  enqueuePunch,
  flushTabletQueue,
  listQueuedPunches,
  type QueueSenderOutcome,
} from "@/lib/queue";
import type {
  QueuedTabletPunch,
  StoredStationCredentials,
  TabletClockPayload,
  TabletSession,
} from "@/lib/types";

const QUEUE_POLL_MS = 4_000;
const AUTO_SYNC_MS = 10_000;

export interface TabletQueueState {
  isOnline: boolean;
  pending: QueuedTabletPunch[];
  syncing: boolean;
  syncMessage: string | null;
  syncError: string | null;
  queueOfflinePunch: (
    payload: TabletClockPayload,
    meta?: { displayName?: string | null; branch?: string | null; error?: string }
  ) => Promise<void>;
  triggerSync: () => Promise<void>;
  refreshQueue: () => Promise<void>;
}

export function useTabletQueue(
  session: TabletSession | null,
  credentials: StoredStationCredentials | null,
  onSessionUpdated: (next: TabletSession) => Promise<void>
): TabletQueueState {
  const [isOnline, setIsOnline] = useState(true);
  const [pending, setPending] = useState<QueuedTabletPunch[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const inFlight = useRef(false);
  const sessionRef = useRef(session);
  const credsRef = useRef(credentials);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    credsRef.current = credentials;
  }, [credentials]);

  const refreshQueue = useCallback(async () => {
    setPending(await listQueuedPunches());
  }, []);

  const syncPending = useCallback(async () => {
    const active = sessionRef.current;
    if (!active || inFlight.current) return;

    const current = await listQueuedPunches();
    if (current.length === 0) return;

    inFlight.current = true;
    setSyncing(true);
    setSyncError(null);

    try {
      const result = await flushTabletQueue(async (payload): Promise<QueueSenderOutcome> => {
        const latestSession = sessionRef.current ?? active;
        try {
          const out = await submitTabletPunch(latestSession, credsRef.current, payload);
          if (out.updatedSession) {
            sessionRef.current = out.updatedSession;
            await onSessionUpdated(out.updatedSession);
          }
          setIsOnline(true);
          return {
            ok: true,
            message: out.response.message ?? "Synced queued punch.",
          };
        } catch (err) {
          if (err instanceof HttpError && [400, 403, 404].includes(err.status)) {
            setIsOnline(true);
            return {
              ok: false,
              permanentError: true,
              message: err.message,
            };
          }
          if (err instanceof NetworkError) {
            setIsOnline(false);
            return {
              ok: false,
              retryable: true,
              message: err.message,
            };
          }
          return {
            ok: false,
            retryable: true,
            message: err instanceof Error ? err.message : "Sync paused; will retry.",
          };
        }
      });

      await refreshQueue();
      if (result.sent > 0) {
        setSyncMessage(result.message);
      } else if (result.retired > 0) {
        setSyncError(result.message);
      }
    } finally {
      inFlight.current = false;
      setSyncing(false);
    }
  }, [onSessionUpdated, refreshQueue]);

  // Monitor native connectivity state and app resume events.
  useEffect(() => {
    let mounted = true;

    void Network.getNetworkStateAsync()
      .then((state) => {
        if (!mounted) return;
        const connected =
          state.isConnected === true && state.isInternetReachable !== false;
        setIsOnline(connected);
        if (connected) {
          void syncPending();
        }
      })
      .catch(() => undefined);

    const netSub = Network.addNetworkStateListener((state) => {
      const connected =
        state.isConnected === true && state.isInternetReachable !== false;
      setIsOnline(connected);
      if (connected) {
        void syncPending();
      }
    });

    const appSub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void syncPending();
      }
    });

    return () => {
      mounted = false;
      netSub.remove();
      appSub.remove();
    };
  }, [syncPending]);

  useEffect(() => {
    void refreshQueue();
    const timer = setInterval(() => {
      void refreshQueue();
    }, QUEUE_POLL_MS);
    return () => clearInterval(timer);
  }, [refreshQueue]);

  useEffect(() => {
    if (pending.length === 0) return;
    const timer = setInterval(() => {
      void syncPending();
    }, AUTO_SYNC_MS);
    return () => clearInterval(timer);
  }, [pending.length, syncPending]);

  const queueOfflinePunch = useCallback(
    async (
      payload: TabletClockPayload,
      meta?: { displayName?: string | null; branch?: string | null; error?: string }
    ) => {
      const updated = await enqueuePunch(payload, meta);
      setPending(updated);
      setIsOnline(false);
      setSyncMessage(null);
    },
    []
  );

  const triggerSync = useCallback(async () => {
    try {
      const state = await Network.getNetworkStateAsync();
      setIsOnline(state.isConnected === true && state.isInternetReachable !== false);
    } catch {
      /* continue attempt anyway */
    }
    await syncPending();
  }, [syncPending]);

  return {
    isOnline,
    pending,
    syncing,
    syncMessage,
    syncError,
    queueOfflinePunch,
    triggerSync,
    refreshQueue,
  };
}
