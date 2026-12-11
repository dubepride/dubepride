/**
 * /iclock/devicecmd — Native ZKTeco ADMS Command Execution Return Endpoint
 * Terminals POST command execution results here (`ID=1&Return=0&CMD=AC_UNLOCK`),
 * and INFO payloads containing device firmware/user/log counts.
 */
import type { NextRequest } from "next/server";
import {
  acknowledgeDeviceCommands,
  findTerminal,
  getDb,
  touchTerminal,
  updateTerminalProtocolMeta,
} from "@/lib/db";
import { extractDeviceInfoSummary, parseDeviceCmdReturns } from "@/lib/device-protocol";

function ack(message = "OK\n"): Response {
  return new Response(message, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export async function POST(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const serial =
    params.get("SN") ??
    params.get("sn") ??
    params.get("mac") ??
    request.headers.get("x-device-sn") ??
    null;
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const clientIp = forwarded || request.headers.get("x-real-ip") || null;

  const body = await request.text();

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
    const returns = parseDeviceCmdReturns(body);
    if (returns.length > 0) {
      await acknowledgeDeviceCommands(db, terminal.Terminal_ID, returns);
    }
    const infoSummary = extractDeviceInfoSummary(body);
    if (infoSummary) {
      await updateTerminalProtocolMeta(db, terminal.Terminal_ID, {
        deviceInfo: infoSummary,
      });
    }
  }

  return ack("OK\n");
}

export async function GET(request: NextRequest) {
  return POST(request);
}
