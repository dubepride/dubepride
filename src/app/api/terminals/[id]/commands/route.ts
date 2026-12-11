/**
 * /api/terminals/[id]/commands — Two-way hardware command queue
 *
 *   GET  → inspect terminal telemetry + recent queued/executed commands
 *   POST → queue a server-to-device ADMS command (door unlock, user sync,
 *          remote fingerprint enrolment, INFO, CHECK, pull_logs, reboot)
 */
import type { NextRequest } from "next/server";
import { currentAccount, requirePermission } from "@/lib/auth";
import {
  allEmployees,
  employeeById,
  expireStaleTerminals,
  getDb,
  listDeviceCommands,
  normalizeTerminalProtocol,
  queueDeviceCommand,
  resolveEmployee,
  terminalById,
  updateTerminalProtocolMeta,
} from "@/lib/db";
import {
  buildDeleteUserCommand,
  buildEnrollFpCommand,
  buildUnlockDoorCommand,
  buildUserInfoCommand,
  extractNumericPin,
} from "@/lib/device-protocol";

const NO_STORE = { "Cache-Control": "no-store" };

function parseTerminalId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function bad(error: string, status = 400): Response {
  return Response.json({ ok: false, error }, { status, headers: NO_STORE });
}

export async function GET(
  _req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
): Promise<Response> {
  const guard = await requirePermission("can_view_devices");
  if (guard) return guard;

  const terminalId = parseTerminalId((await ctx.params).id);
  if (!terminalId) return bad("Invalid terminal id.");

  await expireStaleTerminals(await getDb());
  const terminal = await terminalById(terminalId);
  if (!terminal) return bad("Terminal not found.", 404);

  const commands = await listDeviceCommands(terminalId, 40);
  return Response.json(
    {
      ok: true,
      terminal: {
        id: terminal.Terminal_ID,
        location: terminal.Location_Name,
        serialNumber: terminal.Serial_Number ?? terminal.Terminal_MAC,
        status: terminal.Status,
        lastPing: terminal.Last_Ping,
        protocol: normalizeTerminalProtocol(terminal.Protocol),
        pushVersion: terminal.Push_Version ?? "",
        attlogStamp: terminal.Attlog_Stamp ?? "0",
        deviceInfo: terminal.Device_Info ?? "",
      },
      commands,
    },
    { headers: NO_STORE }
  );
}

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
): Promise<Response> {
  const guard = await requirePermission("can_config_devices");
  if (guard) return guard;

  const terminalId = parseTerminalId((await ctx.params).id);
  if (!terminalId) return bad("Invalid terminal id.");

  await expireStaleTerminals(await getDb());
  const terminal = await terminalById(terminalId);
  if (!terminal) return bad("Terminal not found.", 404);

  if (terminal.Clocking_Method === "Geofence") {
    return bad("Virtual Geofence stations do not accept hardware ADMS commands.", 409);
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return bad("Invalid JSON body.");
  }

  const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
  if (!action) return bad("action is required.");

  const account = await currentAccount();
  const createdBy = account?.name || "Admin";
  const commandIds: number[] = [];

  if (action === "unlock_door") {
    commandIds.push(
      await queueDeviceCommand({
        terminalId,
        commandType: "UNLOCK_DOOR",
        commandText: buildUnlockDoorCommand(),
        createdBy,
      })
    );
  } else if (action === "cancel_alarm") {
    commandIds.push(
      await queueDeviceCommand({
        terminalId,
        commandType: "CANCEL_ALARM",
        commandText: "AC_UNALARM",
        createdBy,
      })
    );
  } else if (action === "info") {
    commandIds.push(
      await queueDeviceCommand({
        terminalId,
        commandType: "INFO",
        commandText: "INFO",
        createdBy,
      })
    );
  } else if (action === "check") {
    commandIds.push(
      await queueDeviceCommand({
        terminalId,
        commandType: "CHECK",
        commandText: "CHECK",
        createdBy,
      })
    );
  } else if (action === "pull_logs") {
    await updateTerminalProtocolMeta(await getDb(), terminalId, { attlogStamp: "0" });
    commandIds.push(
      await queueDeviceCommand({
        terminalId,
        commandType: "PULL_LOGS",
        commandText: "CHECK",
        createdBy,
      })
    );
  } else if (action === "reboot") {
    commandIds.push(
      await queueDeviceCommand({
        terminalId,
        commandType: "REBOOT",
        commandText: "REBOOT",
        createdBy,
      })
    );
  } else if (action === "clear_log") {
    commandIds.push(
      await queueDeviceCommand({
        terminalId,
        commandType: "CLEAR_LOG",
        commandText: "CLEAR LOG",
        createdBy,
      })
    );
  } else if (action === "sync_user") {
    const empId = Number(body.employeeId);
    const emp = Number.isInteger(empId) && empId > 0
      ? await employeeById(empId)
      : typeof body.pin === "string" && body.pin.trim()
        ? await resolveEmployee(await getDb(), body.pin.trim())
        : null;
    if (!emp) return bad("Employee not found for user sync.", 404);
    const pin = extractNumericPin(emp.ERP_User_ID, emp.Employee_ID);
    commandIds.push(
      await queueDeviceCommand({
        terminalId,
        commandType: "SYNC_USER",
        commandText: buildUserInfoCommand({
          pin,
          name: emp.Full_Name,
          pushVersion: terminal.Push_Version,
        }),
        createdBy,
      })
    );
  } else if (action === "sync_all_users") {
    const roster = (await allEmployees()).filter((e) => e.Status !== "Inactive");
    const branch = (terminal.Branch_Name ?? "").trim().toLowerCase();
    const branchMatched = branch
      ? roster.filter((e) => (e.Branch_Name ?? "").trim().toLowerCase() === branch)
      : [];
    const targetRoster = branchMatched.length > 0 ? branchMatched : roster;
    if (targetRoster.length === 0) {
      return bad("No active employees available to sync to this terminal.", 409);
    }
    for (const emp of targetRoster) {
      const pin = extractNumericPin(emp.ERP_User_ID, emp.Employee_ID);
      commandIds.push(
        await queueDeviceCommand({
          terminalId,
          commandType: "SYNC_USER",
          commandText: buildUserInfoCommand({
            pin,
            name: emp.Full_Name,
            pushVersion: terminal.Push_Version,
          }),
          createdBy,
        })
      );
    }
  } else if (action === "delete_user") {
    const empId = Number(body.employeeId);
    let pin = typeof body.pin === "string" ? body.pin.trim() : "";
    if (!pin && Number.isInteger(empId) && empId > 0) {
      const emp = await employeeById(empId);
      if (emp) pin = extractNumericPin(emp.ERP_User_ID, emp.Employee_ID);
    }
    if (!pin) return bad("employeeId or pin is required for delete_user.");
    commandIds.push(
      await queueDeviceCommand({
        terminalId,
        commandType: "DELETE_USER",
        commandText: buildDeleteUserCommand({
          pin,
          pushVersion: terminal.Push_Version,
        }),
        createdBy,
      })
    );
  } else if (action === "enroll_fp") {
    const empId = Number(body.employeeId);
    const fingerIndex = Number(body.fingerIndex);
    if (!Number.isInteger(empId) || empId <= 0) {
      return bad("employeeId is required for enroll_fp.");
    }
    if (!Number.isInteger(fingerIndex) || fingerIndex < 0 || fingerIndex > 4) {
      return bad("fingerIndex must be an integer between 0 and 4.");
    }
    const emp = await employeeById(empId);
    if (!emp) return bad("Employee not found.", 404);
    const pin = extractNumericPin(emp.ERP_User_ID, emp.Employee_ID);

    commandIds.push(
      await queueDeviceCommand({
        terminalId,
        commandType: "SYNC_USER",
        commandText: buildUserInfoCommand({
          pin,
          name: emp.Full_Name,
          pushVersion: terminal.Push_Version,
        }),
        createdBy,
      }),
      await queueDeviceCommand({
        terminalId,
        commandType: "ENROLL_FP",
        commandText: buildEnrollFpCommand({ pin, fingerIndex }),
        createdBy,
      })
    );
  } else {
    return bad(`Unsupported action "${action}".`);
  }

  return Response.json(
    { ok: true, queued: commandIds.length, commandIds },
    { headers: NO_STORE }
  );
}
