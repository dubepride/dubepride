/**
 * ============================================================================
 *  /api/biometrics/push & /iclock/cdata — Universal Terminal Listener
 *  (ZKTeco ADMS / eSSL / BioTime / Hikvision ISAPI / Anviz / Generic Webhook)
 * ============================================================================
 *
 *  Public endpoint that IP fingerprint, face, and card terminals dial into.
 *  Supports:
 *    1. ZKTeco / eSSL / ZKBio ADMS Push Protocol (/iclock/cdata & /api/biometrics/push)
 *       • GET ?SN=<serial>&options=all → dynamic ADMS configuration handshake
 *       • POST ?SN=<serial>&table=ATTLOG → tab-separated (\t) or key=value lines
 *       • POST ?SN=<serial>&table=rtlog / tabledata → access control real-time logs
 *       • POST ?SN=<serial>&table=OPERLOG → template/fingerprint enrolment sync
 *    2. Hikvision ISAPI HTTP Listening / Event Push (JSON, multipart/form-data, XML)
 *    3. Generic JSON, Array of JSON, CSV, and Query-String Webhooks
 *    4. Automatic Terminal Discovery + Timestamp Deduplication + ERP Trigger
 */

import type { NextRequest } from "next/server";
import { after } from "next/server";
import { currentAccount } from "@/lib/auth";
import {
  findTerminal,
  getDb,
  insertPunch,
  normalizeTerminalDirectionMode,
  recordDeviceEnrolledFinger,
  resolveEmployee,
  touchTerminal,
  updateTerminalProtocolMeta,
} from "@/lib/db";
import {
  buildAdmsOptions,
  extractMultipartTextParts,
  parseDeviceEvents,
  parseOperlogEnrolments,
  verifyTerminalCommKey,
} from "@/lib/device-protocol";
import { runErpSync } from "@/lib/erp";
import { isBackgroundServicesRunning } from "@/lib/mock-generator";
import type { PunchDirection, TerminalProtocol, TerminalRow, VerifyResult } from "@/lib/types";

/** Devices expect a plain-text acknowledgement, not JSON. */
function ack(message: string, status = 200): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function extractSerial(params: URLSearchParams, headers: Headers): string | null {
  return (
    params.get("SN") ??
    params.get("sn") ??
    params.get("mac") ??
    params.get("deviceId") ??
    headers.get("x-device-sn") ??
    null
  );
}

function extractClientIp(headers: Headers): string | null {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers.get("x-real-ip") || null;
}

async function isAuthorizedForTerminal(
  terminal: TerminalRow | null,
  protocolHint: TerminalProtocol,
  query: URLSearchParams,
  headers: Headers
): Promise<boolean> {
  if (
    verifyTerminalCommKey({
      protocol: terminal?.Protocol ?? protocolHint,
      configuredCommKey: terminal?.Comm_Key,
      globalPushKey: process.env.BIOMETRIC_PUSH_KEY,
      query,
      headers,
    })
  ) {
    return true;
  }
  const account = await currentAccount().catch(() => null);
  return Boolean(
    account?.permissions?.can_view_devices || account?.permissions?.can_view_settings
  );
}

/* ------------------------------------------------------------------ */
/* POST — transaction, rtlog, & OPERLOG push                           */
/* ------------------------------------------------------------------ */

export async function POST(request: NextRequest) {
  const url = request.nextUrl;
  const params = url.searchParams;
  const table = params.get("table")?.trim().toUpperCase() || null;
  const tablename = params.get("tablename")?.trim().toLowerCase() || null;

  const contentType = request.headers.get("content-type") ?? "";
  let body = "";
  let multipartTextParts: string[] = [];

  if (contentType.toLowerCase().includes("multipart/")) {
    const rawBytes = new Uint8Array(await request.arrayBuffer());
    multipartTextParts = extractMultipartTextParts(rawBytes, contentType);
    body = multipartTextParts.join("\n");
  } else {
    body = await request.text();
  }

  const serial = extractSerial(params, request.headers);
  const clientIp = extractClientIp(request.headers);

  const isHikvision =
    body.includes("AccessControllerEvent") || body.includes("EventNotificationAlert");
  const protocolHint: TerminalProtocol = isHikvision ? "Hikvision" : "ADMS";

  const db = await getDb();
  let terminal = await findTerminal(db, {
    sn: serial,
    mac: serial,
    ip: clientIp,
    autoDiscover: true,
    protocol: protocolHint,
  });
  if (terminal) {
    await touchTerminal(db, terminal.Terminal_ID);
  }

  if (!(await isAuthorizedForTerminal(terminal, protocolHint, params, request.headers))) {
    return ack("UNAUTHORIZED\n", 401);
  }

  const attStamp = params.get("Stamp") ?? params.get("ATTLOGStamp") ?? null;
  const opStamp = params.get("OpStamp") ?? params.get("OPERLOGStamp") ?? null;
  const pushVer = params.get("pushver") ?? params.get("PushVer") ?? null;

  // 1. OPERLOG / Push v3 template & user uploads: update finger enrolment state
  const isOperlog =
    table === "OPERLOG" ||
    (table === "TABLEDATA" &&
      ["templatev10", "biodata", "user", "userpic"].includes(tablename ?? ""));

  if (isOperlog) {
    const enrolments = parseOperlogEnrolments(body);
    for (const item of enrolments) {
      await recordDeviceEnrolledFinger(db, item.employeeRef, item.fingerIndex);
    }
    if (terminal) {
      await updateTerminalProtocolMeta(db, terminal.Terminal_ID, {
        operlogStamp: opStamp ?? attStamp,
        pushVersion: pushVer,
      });
    }
    return ack("OK\n");
  }

  // 2. Auxiliary non-attendance tables (RTSTATE, OPTIONS, ATTPHOTO, ERRORLOG,
  // and non-transaction TABLEDATA like userauthorize/timezone/holiday/extuser)
  const isAttendanceTable =
    !table ||
    table === "ATTLOG" ||
    table === "RTLOG" ||
    (table === "TABLEDATA" && (!tablename || ["transaction", "rtlog", "attlog"].includes(tablename)));

  if (!isAttendanceTable) {
    if (terminal) {
      await updateTerminalProtocolMeta(db, terminal.Terminal_ID, {
        operlogStamp: opStamp,
        pushVersion: pushVer,
      });
    }
    return ack("OK\n");
  }

  // 3. Attendance / access-control log parsing (sorted chronologically)
  let timezone = terminal?.Timezone || "Africa/Harare";
  let events = parseDeviceEvents(body, params, timezone, {
    table,
    multipartTextParts,
  });

  if (!terminal && events.length > 0 && events[0].deviceSn) {
    terminal = await findTerminal(db, {
      sn: events[0].deviceSn,
      mac: events[0].deviceSn,
      ip: clientIp,
      autoDiscover: true,
      protocol: protocolHint,
    });
    if (terminal) {
      await touchTerminal(db, terminal.Terminal_ID);
      if (!(await isAuthorizedForTerminal(terminal, protocolHint, params, request.headers))) {
        return ack("UNAUTHORIZED\n", 401);
      }
      const nextTz = terminal.Timezone || "Africa/Harare";
      if (nextTz !== timezone) {
        timezone = nextTz;
        events = parseDeviceEvents(body, params, timezone, {
          table,
          multipartTextParts,
        });
      }
    }
  }

  if (terminal) {
    await updateTerminalProtocolMeta(db, terminal.Terminal_ID, {
      attlogStamp: attStamp,
      pushVersion: pushVer,
    });
  }

  if (events.length === 0) {
    return ack("OK\n");
  }

  const dirMode = normalizeTerminalDirectionMode(terminal?.Direction_Mode);

  let received = 0;
  for (const ev of events) {
    const employee = ev.employeeRef ? await resolveEmployee(db, ev.employeeRef) : null;

    let finalDirection: PunchDirection | undefined;
    if (dirMode === "IN_Only") {
      finalDirection = "IN";
    } else if (dirMode === "OUT_Only") {
      finalDirection = "OUT";
    } else if (dirMode === "Device") {
      finalDirection = ev.direction ?? "IN";
    } else {
      finalDirection = ev.explicitDirection ? ev.direction : undefined;
    }

    const verifyResult: VerifyResult =
      employee && !ev.denied ? "Verified" : "Denied";

    await insertPunch({
      employeeRef: ev.employeeRef,
      timestamp: ev.timestamp,
      terminalId: terminal?.Terminal_ID ?? null,
      direction: finalDirection,
      verifyResult,
      verifyMethod: ev.verifyMethod || "Fingerprint",
      rawPayload: ev.raw,
      deduplicate: true,
      timezone,
    });
    received += 1;
  }

  if (!isBackgroundServicesRunning()) {
    after(async () => {
      try {
        await runErpSync("Auto");
      } catch (err) {
        console.error("[push] post-ack ERP sync failed:", err);
      }
    });
  }

  return ack(`OK: ${received}\n`);
}

/* ------------------------------------------------------------------ */
/* GET — ADMS handshake / options / keep-alive                          */
/* ------------------------------------------------------------------ */

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const serial = extractSerial(params, request.headers);
  const clientIp = extractClientIp(request.headers);

  const db = await getDb();
  const terminal = await findTerminal(db, {
    sn: serial,
    mac: serial,
    ip: clientIp,
    autoDiscover: true,
    protocol: "ADMS",
  });
  if (terminal) {
    await touchTerminal(db, terminal.Terminal_ID);
  }

  const pushVer = params.get("pushver") ?? params.get("PushVer") ?? null;
  if (terminal && pushVer) {
    await updateTerminalProtocolMeta(db, terminal.Terminal_ID, {
      pushVersion: pushVer,
    });
  }

  const options = params.get("options");
  if (options && serial) {
    return ack(
      buildAdmsOptions({
        serial,
        attlogStamp: terminal?.Attlog_Stamp,
        operlogStamp: terminal?.Operlog_Stamp,
        timezone: terminal?.Timezone,
        pushVer: pushVer || terminal?.Push_Version,
      })
    );
  }

  return ack("OK\n");
}
