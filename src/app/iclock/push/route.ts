/**
 * /iclock/push — ZKTeco Push v3 Session & Sync Parameter Handshake Endpoint
 */
import type { NextRequest } from "next/server";
import { findTerminal, getDb, touchTerminal, updateTerminalProtocolMeta } from "@/lib/db";
import { buildPushV3OptionsResponse } from "@/lib/device-protocol";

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
    const pushVer = params.get("pushver") ?? "3.0.1";
    await updateTerminalProtocolMeta(db, terminal.Terminal_ID, {
      pushVersion: pushVer,
    });
  }

  return new Response(buildPushV3OptionsResponse(serial || "BIOBRIDGE"), {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(request: NextRequest) {
  return POST(request);
}
