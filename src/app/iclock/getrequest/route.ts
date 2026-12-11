/**
 * /iclock/getrequest — Native ZKTeco ADMS Command Polling & Heartbeat Endpoint
 * ZKTeco terminals poll `GET /iclock/getrequest?SN=<serial>` every 10-30 seconds.
 * Refreshes Last_Ping ("Online") and delivers any pending server-to-device commands
 * (`C:<Command_ID>:<Command_Text>`).
 */
import type { NextRequest } from "next/server";
import {
  dequeueDeviceCommands,
  findTerminal,
  getDb,
  touchTerminal,
  updateTerminalProtocolMeta,
} from "@/lib/db";
import { formatAdmsWireCommand } from "@/lib/device-protocol";

function ack(message = "OK\n"): Response {
  return new Response(message, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const serial =
    params.get("SN") ??
    params.get("sn") ??
    params.get("mac") ??
    request.headers.get("x-device-sn") ??
    null;
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const clientIp = forwarded || request.headers.get("x-real-ip") || null;
  const pushVer = params.get("pushver") ?? params.get("PushVer") ?? null;

  const db = await getDb();
  const terminal = await findTerminal(db, {
    sn: serial,
    mac: serial,
    ip: clientIp,
    autoDiscover: true,
    protocol: "ADMS",
  });
  if (!terminal) {
    return ack("OK\n");
  }

  await touchTerminal(db, terminal.Terminal_ID);
  if (pushVer) {
    await updateTerminalProtocolMeta(db, terminal.Terminal_ID, { pushVersion: pushVer });
  }

  const commands = await dequeueDeviceCommands(db, terminal.Terminal_ID, 10);
  if (commands.length === 0) {
    return ack("OK\n");
  }

  const payload =
    commands.map((c) => formatAdmsWireCommand(c.Command_ID, c.Command_Text)).join("\n") + "\n";
  return ack(payload);
}

export async function POST(request: NextRequest) {
  return GET(request);
}
