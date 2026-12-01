/**
 * ============================================================================
 *  device.ts — Persistent Hardware Station ID & Model Identification
 * ============================================================================
 */

import { Platform } from "react-native";

import { readStationDeviceId, writeStationDeviceId } from "./storage";

export interface StationDeviceIdentity {
  deviceId: string;
  deviceName: string;
}

let cachedIdentity: StationDeviceIdentity | null = null;

function randomHexBlock(length: number): string {
  const chars = "0123456789ABCDEF";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function generateStationId(): string {
  return `BB-TAB-${randomHexBlock(4)}-${randomHexBlock(4)}`;
}

function capitalize(s: string): string {
  if (!s) return "";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function getStationDeviceModelName(): string {
  try {
    const constants = (Platform.constants ?? {}) as Record<string, unknown>;
    const rawBrand =
      typeof constants.Brand === "string"
        ? constants.Brand.trim()
        : typeof constants.Manufacturer === "string"
          ? constants.Manufacturer.trim()
          : "";
    const rawModel = typeof constants.Model === "string" ? constants.Model.trim() : "";
    const rawRelease = typeof constants.Release === "string" ? constants.Release.trim() : "";

    const brand = capitalize(rawBrand);
    let label = "";
    if (brand && rawModel) {
      label = rawModel.toLowerCase().startsWith(brand.toLowerCase())
        ? rawModel
        : `${brand} ${rawModel}`;
    } else {
      label = rawModel || brand || (Platform.OS === "android" ? "Android Tablet" : "Work Tablet");
    }

    if (rawRelease && Platform.OS === "android") {
      return `${label} (Android ${rawRelease})`;
    }
    return label;
  } catch {
    return Platform.OS === "android" ? "Android Work Tablet" : "Work Tablet";
  }
}

export async function getStationDeviceIdentity(): Promise<StationDeviceIdentity> {
  if (cachedIdentity) return cachedIdentity;

  const deviceName = getStationDeviceModelName();
  let deviceId = (await readStationDeviceId())?.trim() || "";
  if (!deviceId) {
    deviceId = generateStationId();
    await writeStationDeviceId(deviceId);
  }

  cachedIdentity = { deviceId, deviceName };
  return cachedIdentity;
}
