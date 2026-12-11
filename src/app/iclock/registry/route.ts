/**
 * /iclock/registry — ZKTeco Push v3 / ZKBioSecurity Device Registration Endpoint
 */
import type { NextRequest } from "next/server";
import { findTerminal, getDb, touchTerminal, updateTerminalProtocolMeta } from "@/lib/db";
import { buildPushV3RegistryResponse, extractDeviceInfoSummary } from "@/lib/device-protocol";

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
  const body = await request.text().catch(() => "");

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
    const verMatch = body.match(/PushVersion\s*=\s*([^\r\n\t&]+)/i);
    const pushVersion = params.get("pushver") ?? verMatch?.[1]?.trim() ?? "3.0.1";
    const deviceInfo = extractDeviceInfoSummary(body);
    await updateTerminalProtocolMeta(db, terminal.Terminal_ID, {
      pushVersion,
      deviceInfo,
    });
  }

  return new Response(buildPushV3RegistryResponse(serial || "BIOBRIDGE"), {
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
