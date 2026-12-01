/**
 * ============================================================================
 *  storage.ts — Dual SecureStore + AsyncStorage persistence for kiosk state
 * ============================================================================
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

import type {
  QueuedTabletPunch,
  RosterMember,
  StoredStationCredentials,
  TabletSession,
} from "./types";

export const STORAGE_KEYS = {
  session: "biobridge.tablet.session.v1",
  credentials: "biobridge.tablet.credentials.v1",
  apiUrl: "biobridge.tablet.apiUrl.v1",
  roster: "biobridge.tablet.roster.v1",
  queue: "biobridge.tablet.queue.v1",
  deviceId: "biobridge.tablet.deviceId.v1",
} as const;

const SECURE_AVAILABLE = Platform.OS !== "web";

async function secureGet(key: string): Promise<string | null> {
  if (SECURE_AVAILABLE) {
    try {
      const val = await SecureStore.getItemAsync(key);
      if (val !== null && val !== undefined) return val;
    } catch {
      /* fallback to AsyncStorage */
    }
  }
  try {
    return await AsyncStorage.getItem(key);
  } catch {
    return null;
  }
}

async function secureSet(key: string, value: string): Promise<void> {
  if (SECURE_AVAILABLE) {
    try {
      await SecureStore.setItemAsync(key, value);
    } catch {
      /* keystore unavailable on some OEM ROMs */
    }
  }
  try {
    await AsyncStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

async function secureDelete(key: string): Promise<void> {
  if (SECURE_AVAILABLE) {
    try {
      await SecureStore.deleteItemAsync(key);
    } catch {
      /* ignore */
    }
  }
  try {
    await AsyncStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await AsyncStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

async function writeJson(key: string, value: unknown): Promise<void> {
  try {
    await AsyncStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

export async function readTabletSession(): Promise<TabletSession | null> {
  const raw = await secureGet(STORAGE_KEYS.session);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as TabletSession;
    return parsed && parsed.station && parsed.token ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeTabletSession(session: TabletSession | null): Promise<void> {
  if (!session) {
    await secureDelete(STORAGE_KEYS.session);
    return;
  }
  await secureSet(STORAGE_KEYS.session, JSON.stringify(session));
}

export async function readStationCredentials(): Promise<StoredStationCredentials | null> {
  const raw = await secureGet(STORAGE_KEYS.credentials);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredStationCredentials;
    return parsed && parsed.email ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeStationCredentials(
  creds: StoredStationCredentials | null
): Promise<void> {
  if (!creds) {
    await secureDelete(STORAGE_KEYS.credentials);
    return;
  }
  await secureSet(STORAGE_KEYS.credentials, JSON.stringify(creds));
}

export async function readSavedApiUrl(): Promise<string | null> {
  return secureGet(STORAGE_KEYS.apiUrl);
}

export async function writeSavedApiUrl(url: string): Promise<void> {
  await secureSet(STORAGE_KEYS.apiUrl, url);
}

export async function readRoster(): Promise<RosterMember[]> {
  return readJson<RosterMember[]>(STORAGE_KEYS.roster, []);
}

export async function writeRoster(roster: RosterMember[]): Promise<void> {
  await writeJson(STORAGE_KEYS.roster, roster);
}

export async function readTabletQueue(): Promise<QueuedTabletPunch[]> {
  return readJson<QueuedTabletPunch[]>(STORAGE_KEYS.queue, []);
}

export async function writeTabletQueue(queue: QueuedTabletPunch[]): Promise<void> {
  await writeJson(STORAGE_KEYS.queue, queue);
}

export async function readStationDeviceId(): Promise<string | null> {
  return secureGet(STORAGE_KEYS.deviceId);
}

export async function writeStationDeviceId(id: string): Promise<void> {
  await secureSet(STORAGE_KEYS.deviceId, id);
}
