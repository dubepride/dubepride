import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildAdmsOptions,
  buildDeleteUserCommand,
  buildEnrollFpCommand,
  buildPushV3OptionsResponse,
  buildPushV3RegistryResponse,
  buildUnlockDoorCommand,
  buildUserInfoCommand,
  extractDeviceInfoSummary,
  extractMultipartTextParts,
  extractNumericPin,
  formatAdmsWireCommand,
  mapStatusToDirection,
  mapVerifyMethod,
  parseDeviceCmdReturns,
  parseDeviceEvents,
  parseDeviceTime,
  parseHikvisionXml,
  parseOperlogEnrolments,
  resolveTzHours,
  resolveTzOffset,
  startOfDayInTimezoneMs,
  verifyTerminalCommKey,
} from "../src/lib/device-protocol.ts";

test("timezone helpers anchor local clock strings and preserve CAT midnight boundary", () => {
  assert.equal(resolveTzOffset("Africa/Harare"), "+02:00");
  assert.equal(resolveTzOffset("Africa/Nairobi"), "+03:00");
  assert.equal(resolveTzHours("Africa/Harare"), 2);
  assert.equal(resolveTzHours("Africa/Nairobi"), 3);
  assert.equal(resolveTzHours("UTC"), 0);

  const hararePunch = parseDeviceTime("2026-12-01 00:30:00", "Africa/Harare");
  assert.equal(hararePunch, Date.parse("2026-11-30T22:30:00.000Z"));

  // In Africa/Harare (+02:00), 2026-12-01 00:30 starts on 2026-12-01 00:00+02 (2026-11-30T22:00Z).
  // In UTC, that same epoch instant belongs to 2026-11-30 00:00Z.
  assert.equal(
    startOfDayInTimezoneMs(hararePunch, "Africa/Harare"),
    Date.parse("2026-11-30T22:00:00.000Z")
  );
  assert.equal(
    startOfDayInTimezoneMs(hararePunch, "UTC"),
    Date.parse("2026-11-30T00:00:00.000Z")
  );
});

test("parseDeviceEvents handles ZKTeco ATTLOG tab-separated & key=value batches in chronological order", () => {
  const body = [
    "1001\t2026-12-01 17:05:00\t1\t15\t0\t0",
    "1001\t2026-12-01 08:01:00\t0\t1\t0\t0",
    "ID=1002&Time=2026-12-01 07:59:30&Status=0&Verify=4",
  ].join("\n");

  const events = parseDeviceEvents(body, new URLSearchParams(), "Africa/Harare", {
    table: "ATTLOG",
  });

  assert.equal(events.length, 3);
  assert.equal(events[0].employeeRef, "1002");
  assert.equal(events[0].verifyMethod, "Card");
  assert.equal(events[0].timestamp, Date.parse("2026-12-01T07:59:30+02:00"));

  assert.equal(events[1].employeeRef, "1001");
  assert.equal(events[1].direction, "IN");
  assert.equal(events[1].verifyMethod, "Fingerprint");

  assert.equal(events[2].employeeRef, "1001");
  assert.equal(events[2].direction, "OUT");
  assert.equal(events[2].verifyMethod, "Face");
});

test("parseDeviceEvents parses ZKTeco access control rtlog, card fallback, denied codes & filters door noise", () => {
  const rtlogBody = [
    // Normal fingerprint punch with inoutstatus=255 (unspecified → auto-alternate)
    "time=2026-12-01 08:10:00\tpin=1001\tcardno=0\teventaddr=1\tevent=0\tinoutstatus=255\tverifytype=1",
    // Unregistered card swiped (pin=0, cardno set, event=27 → Denied)
    "time=2026-12-01 08:11:00\tpin=0\tcardno=884412\teventaddr=1\tevent=27\tinoutstatus=0\tverifytype=4",
    // Illegal / anti-passback denial on registered user (event=23 → Denied)
    "time=2026-12-01 08:12:00\tpin=1002\tcardno=0\teventaddr=1\tevent=23\tinoutstatus=1\tverifytype=1",
    // Pure door sensor / relay noise (event=202, pin=0, cardno=0 → ignored)
    "time=2026-12-01 08:12:05\tpin=0\tcardno=0\teventaddr=1\tevent=202\tinoutstatus=255\tverifytype=0",
  ].join("\n");

  assert.equal(mapStatusToDirection("255"), undefined);
  assert.equal(mapStatusToDirection("1"), "OUT");
  assert.equal(mapStatusToDirection("0"), "IN");
  assert.equal(mapVerifyMethod("pw"), "PIN");

  const events = parseDeviceEvents(rtlogBody, new URLSearchParams(), "Africa/Harare", {
    table: "rtlog",
  });

  assert.equal(events.length, 3);
  assert.equal(events[0].employeeRef, "1001");
  assert.equal(events[0].direction, undefined);
  assert.equal(events[0].denied, undefined);

  assert.equal(events[1].employeeRef, "884412");
  assert.equal(events[1].verifyMethod, "Card");
  assert.equal(events[1].denied, true);

  assert.equal(events[2].employeeRef, "1002");
  assert.equal(events[2].direction, "OUT");
  assert.equal(events[2].denied, true);
});

test("parseOperlogEnrolments extracts FP and BIODATA finger slots 0..4 and skips non-fingerprint BIODATA", () => {
  const operlogBody = [
    "OPLOG 4\t1\t2026-12-01 09:00:00\t0\t0\t0\t0",
    "FP PIN=1001\tFID=2\tSize=1200\tValid=1\tTMP=AAA",
    "FP PIN=1001\tFID=2\tSize=1200\tValid=1\tTMP=AAA",
    "BIODATA Pin=1002\tNo=4\tIndex=0\tValid=1\tType=1\tTmp=BBB",
    "BIODATA Pin=1002\tNo=0\tIndex=0\tValid=1\tType=9\tTmp=FACE",
    "FP PIN=0\tFID=1\tTMP=INVALID",
  ].join("\n");

  const enrols = parseOperlogEnrolments(operlogBody);
  assert.deepEqual(enrols, [
    { employeeRef: "1001", fingerIndex: 2 },
    { employeeRef: "1002", fingerIndex: 4 },
  ]);
});

test("Hikvision binary-safe multipart, JPEG trailing '}' byte, subEventType denied, and XML alerts parse accurately", () => {
  const boundary = "boundary_hik_991";
  const jsonPart = JSON.stringify({
    deviceID: "HIK-DOOR-01",
    dateTime: "2026-12-01T09:15:00+02:00",
    AccessControllerEvent: {
      employeeNoString: "EMP1001",
      subEventType: 76,
      attendanceStatus: "checkIn",
      currentVerifyMode: "pw",
    },
  });

  // Construct multipart body with raw JPEG bytes containing `}` (0x7D) and non-UTF8 bytes (0xFF, 0xD8, 0xFF)
  const enc = new TextEncoder();
  const part1 = enc.encode(
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${jsonPart}\r\n`
  );
  const part2Head = enc.encode(
    `--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`
  );
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x7d, 0x7d, 0x00, 0x7d, 0xd9]);
  const epilogue = enc.encode(`\r\n--${boundary}--\r\n`);

  const combined = new Uint8Array(
    part1.length + part2Head.length + fakeJpeg.length + epilogue.length
  );
  let offset = 0;
  for (const chunk of [part1, part2Head, fakeJpeg, epilogue]) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }

  const textParts = extractMultipartTextParts(
    combined,
    `multipart/form-data; boundary=${boundary}`
  );
  assert.equal(textParts.length, 1);

  const events = parseDeviceEvents("", new URLSearchParams(), "Africa/Harare", {
    multipartTextParts: textParts,
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].employeeRef, "EMP1001");
  assert.equal(events[0].verifyMethod, "PIN");
  assert.equal(events[0].denied, true);
  assert.equal(events[0].deviceSn, "HIK-DOOR-01");

  const xml = `
    <EventNotificationAlert>
      <macAddress>AA:BB:CC:DD:EE:01</macAddress>
      <dateTime>2026-12-01T09:20:00+02:00</dateTime>
      <AccessControllerEvent>
        <employeeNoString>1004</employeeNoString>
        <currentVerifyMode>faceOrFp</currentVerifyMode>
        <attendanceStatus>checkOut</attendanceStatus>
        <subEventType>75</subEventType>
      </AccessControllerEvent>
    </EventNotificationAlert>`;
  const xmlEv = parseHikvisionXml(xml, "Africa/Harare");
  assert.ok(xmlEv);
  assert.equal(xmlEv.employeeRef, "1004");
  assert.equal(xmlEv.verifyMethod, "Face");
  assert.equal(xmlEv.direction, "OUT");
  assert.equal(xmlEv.denied, undefined);
});

test("ADMS handshakes (v2, v2.4, Push v3) and two-way command builders/returns format properly", () => {
  const optsV2 = buildAdmsOptions({
    serial: "ZK-SN-1",
    attlogStamp: "999900",
    operlogStamp: "1234",
    timezone: "Africa/Nairobi",
    pushVer: "2.2.14",
  });
  assert.match(optsV2, /ATTLOGStamp=999900/);
  assert.match(optsV2, /OPERLOGStamp=1234/);
  assert.match(optsV2, /TransFlag=1111000000/);
  assert.match(optsV2, /TimeZone=3\n/);

  const optsV24 = buildAdmsOptions({
    serial: "ZK-SN-1",
    attlogStamp: "0",
    operlogStamp: "0",
    timezone: "Africa/Harare",
    pushVer: "2.4.1",
  });
  assert.match(optsV24, /TransFlag=TransData AttLog/);
  assert.match(optsV24, /TimeZone=2\n/);

  assert.equal(buildPushV3RegistryResponse("AC-01"), "RegistryCode=BIOBRIDGE-AC-01\n");
  assert.match(buildPushV3OptionsResponse("AC-01"), /PushVersion=3\.0\.1/);

  assert.equal(extractNumericPin("EMP1001", 1), "1001");
  assert.equal(buildUnlockDoorCommand(), "AC_UNLOCK");

  const uV2 = buildUserInfoCommand({ pin: "1001", name: "Admin\t\nUser", pushVersion: "2.2" });
  assert.equal(
    uV2,
    "DATA UPDATE USERINFO PIN=1001\tName=Admin User\tPri=0\tPasswd=\tCard=\tGrp=1\tTZ=0000000100000000"
  );
  const uV3 = buildUserInfoCommand({ pin: "1001", name: "Admin", pushVersion: "3.0.1" });
  assert.equal(uV3, "DATA UPDATE user Pin=1001\tName=Admin\tPri=0\tPasswd=\tCardNo=\tGroup=1");
  assert.equal(buildDeleteUserCommand({ pin: "1001", pushVersion: "3.0" }), "DATA DELETE user Pin=1001");
  assert.equal(buildEnrollFpCommand({ pin: "1001", fingerIndex: 2 }), "ENROLL_FP PIN=1001\tFID=2\tRETRY=3\tOVERWRITE=1");
  assert.equal(formatAdmsWireCommand(42, "AC_UNLOCK"), "C:42:AC_UNLOCK");

  const rets = parseDeviceCmdReturns(
    "ID=42&Return=0&CMD=AC_UNLOCK\nID=43&Return=-1001&CMD=ENROLL_FP\n~DeviceName=F18\nFWVersion=6.60\nUserCount=12\nFPCount=30"
  );
  assert.equal(rets.length, 2);
  assert.deepEqual(rets[0], { id: 42, returnCode: 0, cmd: "AC_UNLOCK", raw: "ID=42&Return=0&CMD=AC_UNLOCK" });
  assert.deepEqual(rets[1], { id: 43, returnCode: -1001, cmd: "ENROLL_FP", raw: "ID=43&Return=-1001&CMD=ENROLL_FP" });

  const info = extractDeviceInfoSummary("~DeviceName=F18\nFWVersion=6.60\nUserCount=12\nFPCount=30");
  assert.equal(info, "F18 · FW 6.60 · Users: 12 · FP: 30");
});

test("verifyTerminalCommKey enforces webhook Comm_Key while allowing unauthenticated ADMS", () => {
  assert.equal(
    verifyTerminalCommKey({
      protocol: "ADMS",
      configuredCommKey: "secret-123",
      query: new URLSearchParams(),
      headers: new Headers(),
    }),
    true
  );
  assert.equal(
    verifyTerminalCommKey({
      protocol: "Hikvision",
      configuredCommKey: "secret-123",
      query: new URLSearchParams(),
      headers: new Headers(),
    }),
    false
  );
  assert.equal(
    verifyTerminalCommKey({
      protocol: "Webhook",
      configuredCommKey: "secret-123",
      query: new URLSearchParams(),
      headers: new Headers({ Authorization: "Bearer secret-123" }),
    }),
    true
  );
  assert.equal(
    verifyTerminalCommKey({
      protocol: "Hikvision",
      configuredCommKey: "0",
      query: new URLSearchParams(),
      headers: new Headers(),
    }),
    true
  );
  // Global BIOMETRIC_PUSH_KEY protects non-ADMS webhooks even when Comm_Key is blank/"0"
  assert.equal(
    verifyTerminalCommKey({
      protocol: "Hikvision",
      configuredCommKey: "",
      globalPushKey: "env-push-secret",
      query: new URLSearchParams(),
      headers: new Headers(),
    }),
    false
  );
  assert.equal(
    verifyTerminalCommKey({
      protocol: "Hikvision",
      configuredCommKey: "",
      globalPushKey: "env-push-secret",
      query: new URLSearchParams(),
      headers: new Headers({ "x-push-key": "env-push-secret" }),
    }),
    true
  );
  // Standard ZKTeco ADMS stays reachable even with BIOMETRIC_PUSH_KEY set
  assert.equal(
    verifyTerminalCommKey({
      protocol: "ADMS",
      configuredCommKey: "",
      globalPushKey: "env-push-secret",
      query: new URLSearchParams(),
      headers: new Headers(),
    }),
    true
  );
});
