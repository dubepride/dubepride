/**
 * ============================================================================
 *  types.ts — Wire and local contracts for BioBridge Work Tablet Station
 * ============================================================================
 */

export type PunchDirection = "IN" | "OUT";

export interface TabletStationProfile {
  accountId: number;
  name: string;
  email: string;
  levelName: string;
  branchId: number | null;
  branchName: string | null;
}

export interface RosterMember {
  employeeId: number;
  erpUserId: string;
  fullName: string;
  department: string;
  branch: string | null;
}

export interface StoredStationCredentials {
  email: string;
  password: string;
  apiUrl: string;
}

export interface TabletSession {
  authMode: "bearer" | "cookie";
  token: string;
  expiresAt: number | null;
  station: TabletStationProfile;
  apiUrl: string;
  mobileKey: string;
  deviceId: string;
  deviceName: string;
  signedInAt: number;
}

export interface TabletClockPayload {
  employeeRef: string;
  direction?: PunchDirection;
  timestamp: number;
  clientPunchId: string;
  deviceId: string;
  deviceName: string;
}

export interface TabletClockApiResponse {
  ok: boolean;
  duplicate?: boolean;
  punch?: {
    punchId?: number;
    employeeId: number;
    erpUserId?: string;
    employeeName: string;
    timestamp: number;
    direction: PunchDirection;
    branch: string;
    clockTime: string;
  };
  message?: string;
  error?: string;
}

export interface ConfirmedPunchView {
  kind: "IN" | "OUT" | "OFFLINE";
  employeeName: string;
  employeeRef: string;
  timestamp: number;
  branch: string;
  duplicate?: boolean;
}

export interface QueuedTabletPunch {
  id: string;
  payload: TabletClockPayload;
  queuedAt: number;
  displayName?: string | null;
  branch?: string | null;
  error?: string;
}

export interface FlushDetail {
  id: string;
  ok: boolean;
  retired?: boolean;
  message: string;
}

export interface FlushResult {
  attempted: number;
  sent: number;
  retired: number;
  remaining: number;
  message: string;
  details: FlushDetail[];
}
