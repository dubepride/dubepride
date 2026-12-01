/**
 * ============================================================================
 *  POST /api/tablet/clock — Record Attendance Punch from Tablet Station
 * ============================================================================
 *
 *  Commits a verified punch from the work tablet / phone station directly
 *  into SQLite. Attributed to the tablet station's assigned branch with
 *  verifyMethod = "Tablet Station", ready for live dashboard & ERP sync.
 */

import { after, type NextRequest, NextResponse } from "next/server";
import { requireTabletAccount } from "@/lib/auth";
import {
  getDb,
  inferDirection,
  insertPunch,
  queryOne,
  resolveEmployee,
  verifyEmployeeMobilePin,
} from "@/lib/db";
import { runErpSync } from "@/lib/erp";
import { isBackgroundServicesRunning } from "@/lib/mock-generator";
import { clampOfflinePunchTimestamp } from "@/lib/session";
import type { PunchDirection } from "@/lib/types";

const NO_STORE = { "Cache-Control": "no-store" };

function formatClockTime(timestamp: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(timestamp));
}

export async function POST(request: NextRequest): Promise<Response> {
  const auth = await requireTabletAccount(request);
  if ("response" in auth) return auth.response;
  const { account } = auth;

  let body: {
    employeeRef?: string;
    direction?: string;
    pin?: string;
    timestamp?: unknown;
    clientPunchId?: unknown;
    deviceId?: unknown;
    deviceName?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid JSON payload." },
      { status: 400, headers: NO_STORE }
    );
  }

  const ref = (body.employeeRef ?? "").trim();
  if (!ref) {
    return NextResponse.json(
      { ok: false, error: "Employee Number is required." },
      { status: 400, headers: NO_STORE }
    );
  }

  const db = await getDb();
  const employee = await resolveEmployee(db, ref);
  if (!employee) {
    return NextResponse.json(
      { ok: false, error: `Employee "${ref}" not found in system.` },
      { status: 404, headers: NO_STORE }
    );
  }

  if (employee.Status && employee.Status !== "Active") {
    return NextResponse.json(
      { ok: false, error: `Cannot clock: ${employee.Full_Name} is marked as ${employee.Status}.` },
      { status: 403, headers: NO_STORE }
    );
  }

  // If a PIN is supplied, verify it against the employee's record
  if (body.pin) {
    const validPin = await verifyEmployeeMobilePin(employee, body.pin.trim());
    if (!validPin) {
      return NextResponse.json(
        { ok: false, error: "Incorrect 4-digit PIN." },
        { status: 401, headers: NO_STORE }
      );
    }
  }

  // Tablet branch takes precedence, then employee branch, then unassigned
  const targetBranch = account.branchName || employee.Branch_Name || "Main Office";
  const timestamp = clampOfflinePunchTimestamp(body.timestamp);
  const rawCid = typeof body.clientPunchId === "string" ? body.clientPunchId.trim() : "";
  const cid = rawCid.replace(/[^A-Za-z0-9:_.-]/g, "").slice(0, 64);

  const cleanDeviceId =
    typeof body.deviceId === "string" && body.deviceId.trim()
      ? body.deviceId.trim().slice(0, 80)
      : null;
  const cleanDeviceName =
    typeof body.deviceName === "string" && body.deviceName.trim()
      ? body.deviceName.trim().slice(0, 120)
      : null;

  // Idempotency check so replayed offline punches cannot double-record.
  if (cid) {
    const existing = await queryOne<{
      Log_ID: number;
      Timestamp: number;
      Direction: PunchDirection;
      Branch_Name: string | null;
    }>(
      db,
      `SELECT Log_ID, Timestamp, Direction, Branch_Name
         FROM Attendance_Logs
        WHERE Employee_ID = ?
          AND Verify_Method = 'Tablet Station'
          AND (instr(COALESCE(Raw_Payload, ''), ?) > 0 OR Timestamp = ?)
        ORDER BY Log_ID DESC
        LIMIT 1`,
      employee.Employee_ID,
      `cid=${cid}&`,
      timestamp
    );

    if (existing) {
      const clockTime = formatClockTime(existing.Timestamp);
      const branch = existing.Branch_Name || targetBranch;
      return NextResponse.json(
        {
          ok: true,
          duplicate: true,
          punch: {
            punchId: existing.Log_ID,
            employeeId: employee.Employee_ID,
            erpUserId: employee.ERP_User_ID,
            employeeName: employee.Full_Name,
            timestamp: existing.Timestamp,
            direction: existing.Direction,
            branch,
            clockTime,
          },
          message: `${employee.Full_Name} clocked ${existing.Direction === "IN" ? "IN" : "OUT"} at ${clockTime}.`,
        },
        { headers: NO_STORE }
      );
    }
  }

  let direction: PunchDirection;
  if (body.direction === "IN" || body.direction === "OUT") {
    direction = body.direction;
  } else {
    direction = await inferDirection(employee.Employee_ID, timestamp);
  }

  const rawPayload = `${cid ? `TABLET cid=${cid}&` : "TABLET "}id=${employee.Employee_ID}&emp=${employee.ERP_User_ID}&station=${account.name}&branch=${targetBranch}&dir=${direction}`;

  const punchId = await insertPunch({
    employeeRef: employee.ERP_User_ID,
    timestamp,
    terminalId: null,
    erpSyncStatus: "Pending",
    verifyResult: "Verified",
    verifyMethod: "Tablet Station",
    direction,
    branchName: targetBranch,
    rawPayload,
    deviceId: cleanDeviceId,
    deviceName: cleanDeviceName,
  });

  if (!isBackgroundServicesRunning()) {
    after(async () => {
      try {
        await runErpSync("Auto");
      } catch (err) {
        console.error("[tablet/clock] post-ack ERP sync failed:", err);
      }
    });
  }

  const clockTime = formatClockTime(timestamp);

  return NextResponse.json(
    {
      ok: true,
      punch: {
        punchId,
        employeeId: employee.Employee_ID,
        erpUserId: employee.ERP_User_ID,
        employeeName: employee.Full_Name,
        timestamp,
        direction,
        branch: targetBranch,
        clockTime,
      },
      message: `${employee.Full_Name} clocked ${direction === "IN" ? "IN" : "OUT"} at ${clockTime}.`,
    },
    { headers: NO_STORE }
  );
}
