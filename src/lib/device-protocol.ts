/**
 * ============================================================================
 *  device-protocol.ts — Hardware Biometric & Access Control Protocol Parsers
 * ============================================================================
 *
 *  Pure, runtime-dependency-free helpers for:
 *    • ZKTeco / eSSL / BioTime ADMS Push v2, v2.4, and Push v3 (ATTLOG,
 *      OPERLOG, rtlog, tabledata, registry, getrequest, devicecmd)
 *    • Hikvision / MinMoe ISAPI HTTP Listening (JSON, binary-safe
 *      multipart/form-data with snapshots, and XML EventNotificationAlert)
 *    • Generic Anviz / Suprema / REST JSON & CSV webhooks
 *    • Terminal timezone resolution & day-boundary calculations
 *    • Two-way ADMS command framing & Comm_Key verification
 */

import type { PunchDirection, TerminalProtocol } from "./types.ts";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export interface ParsedDeviceEvent {
  employeeRef: string | null;
  timestamp: number;
  direction?: PunchDirection;
  /** True when payload carried an explicit IN/OUT choice (vs default numeric 0). */
  explicitDirection?: boolean;
  verifyMethod: string;
  /** True when the reader itself denied access (e.g. Hikvision subEventType 76 or ZKTeco event 27). */
  denied?: boolean;
  deviceSn?: string | null;
  raw: string;
}

export interface OperlogEnrolment {
  employeeRef: string;
  fingerIndex: number;
}

export interface ParsedDeviceCmdReturn {
  id: number;
  returnCode: number;
  cmd: string;
  raw: string;
}

/* ------------------------------------------------------------------ */
/* Timezone & Timestamp Resolution                                     */
/* ------------------------------------------------------------------ */

export const TIMEZONE_OFFSETS: Record<string, string> = {
  "Africa/Harare": "+02:00",
  "Africa/Johannesburg": "+02:00",
  "Africa/Lusaka": "+02:00",
  "Africa/Gaborone": "+02:00",
  "Africa/Maputo": "+02:00",
  "Africa/Cairo": "+02:00",
  "Africa/Nairobi": "+03:00",
  "Africa/Lagos": "+01:00",
  UTC: "+00:00",
  "Etc/UTC": "+00:00",
  "Europe/London": "+00:00",
  "Asia/Dubai": "+04:00",
  "Asia/Shanghai": "+08:00",
};

/** Resolve any configured timezone string to a numeric `±HH:MM` offset. */
export function resolveTzOffset(tz: string | null | undefined): string {
  const clean = (tz || "Africa/Harare").trim();
  if (TIMEZONE_OFFSETS[clean]) return TIMEZONE_OFFSETS[clean];
  if (/^[+-]\d{2}:\d{2}$/.test(clean)) return clean;

  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: clean,
      timeZoneName: "shortOffset",
    }).formatToParts(new Date());
    const tzPart = parts.find((p) => p.type === "timeZoneName")?.value ?? "";
    // Normalize formats like "GMT+2", "GMT+02:00", "GMT-5:30", "GMT"
    if (tzPart === "GMT" || tzPart === "UTC") return "+00:00";
    const m = tzPart.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/i);
    if (m) {
      const sign = m[1];
      const hh = m[2].padStart(2, "0");
      const mm = (m[3] ?? "00").padStart(2, "0");
      return `${sign}${hh}:${mm}`;
    }
  } catch {
    // Invalid IANA timezone string → safe Zimbabwe/CAT default
  }
  return "+02:00";
}

/** Signed UTC offset in minutes (e.g. Africa/Harare → +120). */
export function resolveTzOffsetMinutes(tz: string | null | undefined): number {
  const offset = resolveTzOffset(tz);
  const m = offset.match(/^([+-])(\d{2}):(\d{2})$/);
  if (!m) return 120;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3]));
}

/** Whole-hour UTC offset for ADMS `TimeZone=` option (e.g. `2`). */
export function resolveTzHours(tz: string | null | undefined): number {
  return Math.trunc(resolveTzOffsetMinutes(tz) / 60);
}

/**
 * Parse a device timestamp string into UTC epoch milliseconds.
 * Naked local wall-clock strings (`2026-12-01 08:02:07`) are anchored
 * to the terminal's configured timezone rather than host/UTC time.
 */
export function parseDeviceTime(
  value: string | null | undefined,
  timezone = "Africa/Harare"
): number {
  if (!value) return Date.now();
  const s = value.trim();
  if (!s) return Date.now();
  if (/^\d{13}$/.test(s)) return Number(s);
  if (/^\d{10}$/.test(s)) return Number(s) * 1000;

  let isoish = s.replace(/\//g, "-").replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(isoish)) {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(isoish)) {
      isoish += ":00";
    }
    isoish += resolveTzOffset(timezone);
  }
  const parsed = new Date(isoish);
  return Number.isNaN(parsed.getTime()) ? Date.now() : parsed.getTime();
}

/**
 * Return the UTC epoch ms corresponding to 00:00:00 on the calendar day
 * of `timestamp` inside `timezone` (prevents 00:00–02:00 CAT day shifts on UTC hosts).
 */
export function startOfDayInTimezoneMs(
  timestamp: number,
  timezone = "Africa/Harare"
): number {
  const offsetMs = resolveTzOffsetMinutes(timezone) * 60_000;
  const local = new Date(timestamp + offsetMs);
  return (
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) -
    offsetMs
  );
}

/* ------------------------------------------------------------------ */
/* Verify Method, Direction & Event Classifiers                        */
/* ------------------------------------------------------------------ */

/** Map ZKTeco ATTLOG / rtlog / Hikvision / webhook verify modes cleanly. */
export function mapVerifyMethod(code: string | number | null | undefined): string {
  if (code === null || code === undefined || code === "") return "Fingerprint";
  const s = String(code).trim().toLowerCase();
  if (!s) return "Fingerprint";
  if (s === "0" || s === "pwd" || s === "password" || s === "pin" || s === "pw") return "PIN";
  if (s === "1" || s === "fp" || s === "finger" || s === "fingerprint") return "Fingerprint";
  if (s === "2" || s === "3" || s === "4" || s === "card" || s === "rfid" || s === "ic") {
    return "Card";
  }
  if (s === "15" || s === "face" || s === "facial") return "Face";
  if (s === "25" || s === "palm") return "Palm";

  // Fuzzy strings from Hikvision ISAPI e.g. "cardOrFp", "faceAndFp", "pw", etc.
  if (s.includes("face")) return "Face";
  if (s.includes("palm")) return "Palm";
  if (s.includes("card") || s.includes("rfid")) return "Card";
  if (s.includes("password") || s.includes("pwd") || s.includes("pin") || s === "pw") return "PIN";
  return "Fingerprint";
}

/**
 * Map ZKTeco ATTLOG / rtlog status codes and webhook directions.
 * Returns `undefined` for `255` / empty ("unspecified" in access-control rtlog).
 */
export function mapStatusToDirection(
  statusRaw: string | number | null | undefined
): PunchDirection | undefined {
  if (statusRaw === null || statusRaw === undefined || statusRaw === "") return undefined;
  const s = String(statusRaw).trim().toUpperCase();
  if (!s || s === "255" || s === "-1" || s === "NONE") return undefined;
  if (s === "1" || s === "2" || s === "5" || s.includes("OUT") || s === "CHECKOUT" || s === "CHECK_OUT") {
    return "OUT";
  }
  if (s === "0" || s === "3" || s === "4" || s.includes("IN") || s === "CHECKIN" || s === "CHECK_IN") {
    return "IN";
  }
  return undefined;
}

/** Hikvision ISAPI AccessControllerEvent subEventType codes representing denied access. */
const HIKVISION_DENIED_SUB_EVENTS = new Set([8, 9, 10, 11, 24, 39, 76, 105]);

/** ZKTeco ADMS rtlog event codes representing denied access / verification failure. */
const ZK_DENIED_EVENTS = new Set([20, 21, 22, 23, 27, 29, 30, 34, 36]);

/* ------------------------------------------------------------------ */
/* Binary-Safe Multipart & XML Extractors (Hikvision ISAPI)            */
/* ------------------------------------------------------------------ */

function latin1SliceToUtf8(rawBytes: Uint8Array, start: number, end: number): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(rawBytes.subarray(start, end));
}

/**
 * Extract only text parts (`application/json`, `application/xml`, `text/*`) from
 * a `multipart/form-data` request body without letting binary JPEG face snapshots
 * corrupt UTF-8 or brace matching.
 */
export function extractMultipartTextParts(
  rawBytes: Uint8Array,
  contentType: string | null | undefined
): string[] {
  if (rawBytes.length === 0) return [];
  const latin1 = new TextDecoder("latin1").decode(rawBytes);

  let boundary: string | null = null;
  if (contentType) {
    const m = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/i);
    if (m) boundary = (m[1] || m[2] || "").trim();
  }
  if (!boundary) {
    const firstLine = latin1.match(/^\s*--([^\r\n]+)/);
    if (firstLine) boundary = firstLine[1].replace(/--$/, "").trim();
  }
  if (!boundary) return [];

  const delimiter = `--${boundary}`;
  const parts: string[] = [];
  let searchFrom = 0;

  while (searchFrom < latin1.length) {
    const idx = latin1.indexOf(delimiter, searchFrom);
    if (idx === -1) break;
    const afterDelim = idx + delimiter.length;
    if (latin1.startsWith("--", afterDelim)) break; // closing epilogue `--boundary--`

    let partStart = afterDelim;
    if (latin1.startsWith("\r\n", partStart)) partStart += 2;
    else if (latin1.startsWith("\n", partStart)) partStart += 1;

    const nextIdx = latin1.indexOf(delimiter, partStart);
    const partEnd = nextIdx === -1 ? latin1.length : nextIdx;

    // Trim trailing CRLF / LF belonging to the next boundary delimiter
    let trimmedPartEnd = partEnd;
    if (trimmedPartEnd >= partStart + 2 && latin1.slice(trimmedPartEnd - 2, trimmedPartEnd) === "\r\n") {
      trimmedPartEnd -= 2;
    } else if (trimmedPartEnd >= partStart + 1 && latin1[trimmedPartEnd - 1] === "\n") {
      trimmedPartEnd -= 1;
    }

    const partView = latin1.slice(partStart, trimmedPartEnd);
    let sepOffset = partView.indexOf("\r\n\r\n");
    let sepLen = 4;
    if (sepOffset === -1) {
      sepOffset = partView.indexOf("\n\n");
      sepLen = 2;
    }

    if (sepOffset !== -1) {
      const headers = partView.slice(0, sepOffset);
      const ctMatch = headers.match(/^content-type:\s*([^\r\n;]+)/im);
      const partType = (ctMatch?.[1] ?? "text/plain").trim().toLowerCase();
      const isBinary =
        partType.startsWith("image/") ||
        partType.startsWith("video/") ||
        partType.startsWith("audio/") ||
        partType === "application/octet-stream";

      if (!isBinary) {
        const bodyStart = partStart + sepOffset + sepLen;
        const text = latin1SliceToUtf8(rawBytes, bodyStart, trimmedPartEnd).trim();
        if (text) parts.push(text);
      }
    }

    searchFrom = partEnd;
  }

  return parts;
}

function xmlTag(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<(?:[a-z0-9_-]+:)?${tag}[^>]*>([^<]*)</(?:[a-z0-9_-]+:)?${tag}>`, "i"));
  const v = m?.[1]?.trim();
  return v ? v : null;
}

function buildHikvisionNormalizedEvent({
  empRef,
  time,
  attStatus,
  verifyMode,
  subEventType,
  deviceSn,
  timezone,
  raw,
}: {
  empRef: string | null;
  time: string | null;
  attStatus: string | null;
  verifyMode: string | null;
  subEventType: number | null;
  deviceSn: string | null;
  timezone: string;
  raw: string;
}): ParsedDeviceEvent | null {
  // Pure door-open/close/heartbeat events have no user identifier
  if (!empRef) return null;
  const denied = subEventType !== null && HIKVISION_DENIED_SUB_EVENTS.has(subEventType);
  return {
    employeeRef: empRef,
    timestamp: parseDeviceTime(time, timezone),
    direction: mapStatusToDirection(attStatus),
    explicitDirection: Boolean(attStatus),
    verifyMethod: mapVerifyMethod(verifyMode),
    ...(denied ? { denied: true } : {}),
    deviceSn,
    raw,
  };
}

/** Parse Hikvision ISAPI `<EventNotificationAlert>` XML payloads cleanly. */
export function parseHikvisionXml(
  xml: string,
  timezone = "Africa/Harare"
): ParsedDeviceEvent | null {
  if (!xml.includes("<") || !/EventNotificationAlert|AccessControllerEvent/i.test(xml)) {
    return null;
  }
  const empRef =
    xmlTag(xml, "employeeNoString") ??
    xmlTag(xml, "cardNo") ??
    xmlTag(xml, "userId") ??
    null;
  const subRaw = xmlTag(xml, "subEventType");
  const subEventType = subRaw && /^\d+$/.test(subRaw) ? Number(subRaw) : null;
  return buildHikvisionNormalizedEvent({
    empRef,
    time: xmlTag(xml, "dateTime") ?? xmlTag(xml, "time"),
    attStatus: xmlTag(xml, "attendanceStatus") ?? xmlTag(xml, "status"),
    verifyMode: xmlTag(xml, "currentVerifyMode") ?? xmlTag(xml, "verifyNo"),
    subEventType,
    deviceSn: xmlTag(xml, "deviceID") ?? xmlTag(xml, "deviceNo") ?? xmlTag(xml, "macAddress"),
    timezone,
    raw: xml,
  });
}

/* ------------------------------------------------------------------ */
/* JSON, Key=Value, rtlog, ATTLOG, CSV, and OPERLOG Parsers             */
/* ------------------------------------------------------------------ */

function parseJsonObject(
  o: Record<string, unknown>,
  timezone: string
): ParsedDeviceEvent | null {
  const str = (v: unknown) =>
    typeof v === "string" || typeof v === "number" ? String(v).trim() : null;

  const hik =
    typeof o.AccessControllerEvent === "object" && o.AccessControllerEvent !== null
      ? (o.AccessControllerEvent as Record<string, unknown>)
      : null;

  if (hik) {
    const empRef =
      str(hik.employeeNoString) ||
      str(hik.cardNo) ||
      str(hik.userId) ||
      null;
    const subRaw = str(hik.subEventType);
    const subEventType = subRaw && /^\d+$/.test(subRaw) ? Number(subRaw) : null;
    return buildHikvisionNormalizedEvent({
      empRef: empRef && empRef !== "0" ? empRef : null,
      time: str(o.dateTime) ?? str(hik.time) ?? str(o.time),
      attStatus: str(hik.attendanceStatus) ?? str(hik.status),
      verifyMode: str(hik.currentVerifyMode) ?? str(hik.verifyNo),
      subEventType,
      deviceSn: str(o.deviceID) ?? str(hik.deviceNo) ?? str(o.macAddress),
      timezone,
      raw: JSON.stringify(o),
    });
  }

  const employeeRef =
    str(o.employeeId) ??
    str(o.employee_id) ??
    str(o.erpUserId) ??
    str(o.pin) ??
    str(o.PIN) ??
    str(o.userId) ??
    str(o.user_id) ??
    str(o.badge_id) ??
    str(o.id);
  const time =
    str(o.timestamp) ??
    str(o.time) ??
    str(o.punchTime) ??
    str(o.DateTime) ??
    str(o.dateTime) ??
    str(o.Time);

  if (!employeeRef && !time) return null;

  const dirRaw = str(o.direction) ?? str(o.status) ?? str(o.Status) ?? str(o.inOut);
  const verifyRaw = str(o.verifyMethod) ?? str(o.verify) ?? str(o.Verify) ?? str(o.verifyType);
  const deviceSn = str(o.sn) ?? str(o.SN) ?? str(o.serialNumber) ?? str(o.mac);

  return {
    employeeRef,
    timestamp: parseDeviceTime(time, timezone),
    direction: mapStatusToDirection(dirRaw),
    explicitDirection: Boolean(o.direction ?? o.inOut),
    verifyMethod: mapVerifyMethod(verifyRaw),
    ...(o.denied === true ? { denied: true } : {}),
    deviceSn,
    raw: JSON.stringify(o),
  };
}

function buildCaseInsensitiveMap(pairs: URLSearchParams): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of pairs.entries()) {
    const lk = k.trim().toLowerCase();
    if (!map.has(lk) && v !== "") map.set(lk, v.trim());
  }
  return map;
}

function firstMapVal(map: Map<string, string>, keys: readonly string[]): string | null {
  for (const k of keys) {
    const v = map.get(k);
    if (v !== undefined && v !== "") return v;
  }
  return null;
}

const EMP_KEYS_LC = [
  "pin",
  "id",
  "emp",
  "empid",
  "employee",
  "ecode",
  "userid",
  "eno",
  "employee_id",
  "badge_id",
];
const TIME_KEYS_LC = ["time", "datetime", "t", "punch_time", "timestamp", "stamp", "time_second"];
const VERIFY_KEYS_LC = ["verify", "verifymethod", "verify_method", "verifytype", "authmode"];

function eventFromPairs(
  pairs: URLSearchParams,
  raw: string,
  timezone: string,
  tableHint?: string | null
): ParsedDeviceEvent | null {
  const map = buildCaseInsensitiveMap(pairs);
  const rawPin = firstMapVal(map, EMP_KEYS_LC);
  const cardNo = map.get("cardno") ?? null;
  const usablePin = rawPin && rawPin !== "0" && rawPin !== "-1" ? rawPin : null;
  const usableCard = cardNo && cardNo !== "0" ? cardNo : null;
  const employeeRef = usablePin ?? usableCard;

  const eventRaw = map.get("event") ?? map.get("eventno") ?? null;
  const eventNum = eventRaw !== null && /^\d+$/.test(eventRaw) ? Number(eventRaw) : null;
  const isRtlog =
    tableHint === "RTLOG" ||
    tableHint === "TABLEDATA" ||
    map.has("inoutstatus") ||
    map.has("verifytype") ||
    map.has("eventaddr");

  // Access control rtlog emits door sensor / exit-button / relay lines with pin=0 & cardno=0
  if (isRtlog && !employeeRef) return null;
  if (eventNum !== null && eventNum >= 200) return null;

  const time = firstMapVal(map, TIME_KEYS_LC);
  if (!employeeRef && !time) return null;

  const explicitDirRaw = map.get("direction") ?? map.get("dir") ?? map.get("inout") ?? null;
  const statusRaw =
    explicitDirRaw ??
    map.get("inoutstatus") ??
    map.get("status") ??
    map.get("punchstate") ??
    null;
  const direction = mapStatusToDirection(statusRaw);
  const verifyRaw = firstMapVal(map, VERIFY_KEYS_LC);
  const denied = eventNum !== null && ZK_DENIED_EVENTS.has(eventNum);

  return {
    employeeRef,
    timestamp: parseDeviceTime(time, timezone),
    direction,
    explicitDirection: Boolean(explicitDirRaw),
    verifyMethod: mapVerifyMethod(verifyRaw),
    ...(denied ? { denied: true } : {}),
    raw,
  };
}

function tryParseJsonPayload(text: string, timezone: string): ParsedDeviceEvent[] | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const json: unknown = JSON.parse(trimmed);
    const arr = Array.isArray(json) ? json : [json];
    const events: ParsedDeviceEvent[] = [];
    for (const item of arr) {
      if (typeof item !== "object" || item === null) continue;
      const ev = parseJsonObject(item as Record<string, unknown>, timezone);
      if (ev) events.push(ev);
    }
    return events;
  } catch {
    return null;
  }
}

/**
 * Parse hardware punches across ADMS ATTLOG, ADMS rtlog/tabledata, Hikvision
 * JSON/XML/multipart, generic JSON, key=value, and CSV webhooks.
 * Returns events sorted chronologically (ascending timestamp).
 */
export function parseDeviceEvents(
  body: string,
  query: URLSearchParams,
  timezone = "Africa/Harare",
  opts?: { table?: string | null; multipartTextParts?: string[] }
): ParsedDeviceEvent[] {
  const tableHint = opts?.table ? opts.table.toUpperCase() : null;
  const textParts = opts?.multipartTextParts;

  let collected: ParsedDeviceEvent[] = [];

  if (textParts && textParts.length > 0) {
    for (const part of textParts) {
      const fromJson = tryParseJsonPayload(part, timezone);
      if (fromJson) {
        collected.push(...fromJson);
        continue;
      }
      const fromXml = parseHikvisionXml(part, timezone);
      if (fromXml) collected.push(fromXml);
    }
    if (collected.length > 0) {
      return sortChronologically(collected);
    }
  }

  const trimmed = body.trim();
  if (!trimmed) {
    const fromQuery = eventFromPairs(query, query.toString(), timezone, tableHint);
    return fromQuery ? [fromQuery] : [];
  }

  // (a) Standard JSON object or array
  const jsonEvents = tryParseJsonPayload(trimmed, timezone);
  if (jsonEvents !== null) {
    return sortChronologically(jsonEvents);
  }

  // (b) Standalone Hikvision XML EventNotificationAlert
  const xmlEvent = parseHikvisionXml(trimmed, timezone);
  if (xmlEvent) {
    return [xmlEvent];
  }

  // (c) Fallback embedded AccessControllerEvent JSON inside raw text
  if (trimmed.includes("AccessControllerEvent") && trimmed.includes("{")) {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const embedded = tryParseJsonPayload(trimmed.slice(firstBrace, lastBrace + 1), timezone);
      if (embedded && embedded.length > 0) return sortChronologically(embedded);
    }
  }

  // (d) Line-by-line ADMS (rtlog key=value, key=value, tab-separated ATTLOG, CSV)
  collected = [];
  for (const segment of trimmed.split(/\r?\n|(?<=\S)&(?=(?:ID|PIN)=)/i)) {
    let line = segment.trim().replace(/^&+/, "");
    if (!line) continue;

    // Strip optional "ATTLOG\t" or "rtlog\t" firmware line prefixes
    if (/^(?:ATTLOG|RTLOG|TRANSACTION)[\t ]+/i.test(line)) {
      line = line.replace(/^(?:ATTLOG|RTLOG|TRANSACTION)[\t ]+/i, "").trim();
    }

    // Ignore non-attendance OPERLOG / USER / FP / FACE / BIODATA records mixed into a batch
    if (/^(?:OPLOG|USER|FP|FACE|BIODATA|USERPIC)[\t ]/i.test(line)) {
      continue;
    }

    if (line.includes("=")) {
      const normalized = line.replace(/\t+/g, "&");
      const ev = eventFromPairs(new URLSearchParams(normalized), line, timezone, tableHint);
      if (ev) collected.push(ev);
      continue;
    }

    if (line.includes("\t")) {
      const cols = line.split("\t").map((c) => c.trim());
      const [pin, time, statusCode, verifyCode] = cols;
      if (pin || time) {
        collected.push({
          employeeRef: pin || null,
          timestamp: parseDeviceTime(time, timezone),
          direction: mapStatusToDirection(statusCode),
          explicitDirection: false,
          verifyMethod: mapVerifyMethod(verifyCode),
          raw: line,
        });
      }
      continue;
    }

    if (line.includes(",")) {
      const [id, time, statusCode, verifyCode] = line.split(",").map((c) => c.trim());
      if (id || time) {
        collected.push({
          employeeRef: id || null,
          timestamp: parseDeviceTime(time, timezone),
          direction: mapStatusToDirection(statusCode),
          explicitDirection: statusCode?.toUpperCase() === "IN" || statusCode?.toUpperCase() === "OUT",
          verifyMethod: mapVerifyMethod(verifyCode),
          raw: line,
        });
      }
    }
  }

  return sortChronologically(collected);
}

function sortChronologically(events: ParsedDeviceEvent[]): ParsedDeviceEvent[] {
  return events
    .map((ev, idx) => ({ ev, idx }))
    .sort((a, b) => a.ev.timestamp - b.ev.timestamp || a.idx - b.idx)
    .map((item) => item.ev);
}

/**
 * Extract enrolled fingerprint slots (`0..4`) pushed by ZKTeco terminals via
 * `table=OPERLOG` (`FP PIN=1001\tFID=2...`) or Push v3 `BIODATA` lines.
 */
export function parseOperlogEnrolments(body: string): OperlogEnrolment[] {
  const results: OperlogEnrolment[] = [];
  const seen = new Set<string>();

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const isFp = /^FP[\t ]+/i.test(line);
    const isBiodata = /^(?:BIODATA|TEMPLATEV10)[\t ]+/i.test(line);
    if (!isFp && !isBiodata) continue;

    const rest = line.replace(/^(?:FP|BIODATA|TEMPLATEV10)[\t ]+/i, "");
    const map = buildCaseInsensitiveMap(new URLSearchParams(rest.replace(/\t+/g, "&")));

    // In BIODATA, Type=1 is fingerprint (Type=9 is visible face, Type=2 is face, etc.)
    const bioType = map.get("type");
    if (isBiodata && bioType && bioType !== "1") continue;

    const pin = map.get("pin");
    const fidRaw = map.get("fid") ?? map.get("fingerid") ?? map.get("no");
    if (!pin || pin === "0" || !fidRaw || !/^\d+$/.test(fidRaw)) continue;

    const fingerIndex = Number(fidRaw);
    if (!Number.isInteger(fingerIndex) || fingerIndex < 0 || fingerIndex > 4) continue;

    const dedupeKey = `${pin.toUpperCase()}#${fingerIndex}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    results.push({ employeeRef: pin, fingerIndex });
  }

  return results;
}

/* ------------------------------------------------------------------ */
/* ADMS Handshake, Push v3 & Command Queue Helpers                     */
/* ------------------------------------------------------------------ */

export function buildAdmsOptions({
  serial,
  attlogStamp,
  operlogStamp,
  timezone,
  pushVer,
}: {
  serial: string;
  attlogStamp?: string | null;
  operlogStamp?: string | null;
  timezone?: string | null;
  pushVer?: string | null;
}): string {
  const attStamp = (attlogStamp ?? "").trim() || "0";
  const opStamp = (operlogStamp ?? "").trim() || "0";
  const verNum = Number.parseFloat((pushVer ?? "").trim());
  const useV24TransFlag = Number.isFinite(verNum) && verNum >= 2.4;
  const transFlag = useV24TransFlag
    ? "TransData AttLog\tOpLog\tEnrollUser\tChgUser\tEnrollFP\tChgFP\tFACE"
    : "1111000000";

  return (
    [
      `GET OPTION FROM: ${serial}`,
      `Stamp=${attStamp}`,
      `ATTLOGStamp=${attStamp}`,
      `OpStamp=${opStamp}`,
      `OPERLOGStamp=${opStamp}`,
      "ATTPHOTOStamp=None",
      "ErrorDelay=30",
      "Delay=10",
      "TransTimes=00:00;14:05",
      "TransInterval=1",
      `TransFlag=${transFlag}`,
      `TimeZone=${resolveTzHours(timezone)}`,
      "Realtime=1",
      "Encrypt=0",
    ].join("\n") + "\n"
  );
}

export function buildPushV3RegistryResponse(serial: string): string {
  const clean = (serial || "BIOBRIDGE").replace(/[^A-Za-z0-9_-]/g, "") || "BIOBRIDGE";
  return `RegistryCode=BIOBRIDGE-${clean}\n`;
}

export function buildPushV3OptionsResponse(serial: string): string {
  const clean = (serial || "BIOBRIDGE").replace(/[^A-Za-z0-9_-]/g, "") || "BIOBRIDGE";
  return (
    [
      "ServerVersion=3.0.1",
      "ServerName=BIOBRIDGE",
      "PushVersion=3.0.1",
      "ErrorDelay=30",
      "RequestDelay=10",
      "TransTimes=00:00;14:05",
      "TransInterval=1",
      "TransTables=User Transaction",
      "Realtime=1",
      `SessionID=${clean}`,
      "TimeoutSec=10",
    ].join("\n") + "\n"
  );
}

/** Extract numeric terminal PIN from `EMP1001` → `"1001"` (falls back to `Employee_ID`). */
export function extractNumericPin(erpUserId: string | null | undefined, employeeId: number): string {
  const digits = (erpUserId ?? "").match(/\d+/);
  return digits ? digits[0] : String(employeeId);
}

/** Sanitize user fields embedded in tab-separated ADMS commands. */
export function sanitizeAdmsField(value: string, maxLen = 48): string {
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function buildUserInfoCommand({
  pin,
  name,
  pri = 0,
  pushVersion,
}: {
  pin: string;
  name: string;
  pri?: 0 | 14;
  pushVersion?: string | null;
}): string {
  const cleanName = sanitizeAdmsField(name || `User ${pin}`, 24);
  if ((pushVersion ?? "").trim().startsWith("3.")) {
    return `DATA UPDATE user Pin=${pin}\tName=${cleanName}\tPri=${pri}\tPasswd=\tCardNo=\tGroup=1`;
  }
  return `DATA UPDATE USERINFO PIN=${pin}\tName=${cleanName}\tPri=${pri}\tPasswd=\tCard=\tGrp=1\tTZ=0000000100000000`;
}

export function buildDeleteUserCommand({
  pin,
  pushVersion,
}: {
  pin: string;
  pushVersion?: string | null;
}): string {
  if ((pushVersion ?? "").trim().startsWith("3.")) {
    return `DATA DELETE user Pin=${pin}`;
  }
  return `DATA DELETE USERINFO PIN=${pin}`;
}

export function buildEnrollFpCommand({
  pin,
  fingerIndex,
  retry = 3,
  overwrite = 1,
}: {
  pin: string;
  fingerIndex: number;
  retry?: number;
  overwrite?: 0 | 1;
}): string {
  const fid = Math.max(0, Math.min(4, Math.round(fingerIndex)));
  return `ENROLL_FP PIN=${pin}\tFID=${fid}\tRETRY=${retry}\tOVERWRITE=${overwrite}`;
}

export function buildUnlockDoorCommand(): string {
  return "AC_UNLOCK";
}

export function formatAdmsWireCommand(commandId: number, commandText: string): string {
  return `C:${commandId}:${commandText}`;
}

/** Parse one or more lines returned to `/iclock/devicecmd` (`ID=12&Return=0&CMD=INFO`). */
export function parseDeviceCmdReturns(body: string): ParsedDeviceCmdReturn[] {
  const results: ParsedDeviceCmdReturn[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("=")) continue;
    const map = buildCaseInsensitiveMap(
      new URLSearchParams(line.replace(/\t+/g, "&"))
    );
    const idRaw = map.get("id");
    if (!idRaw || !/^\d+$/.test(idRaw)) continue;
    const retRaw = map.get("return") ?? "0";
    const returnCode = /^-?\d+$/.test(retRaw) ? Number(retRaw) : -1;
    const cmd = map.get("cmd") ?? "";
    results.push({ id: Number(idRaw), returnCode, cmd, raw: line });
  }
  return results;
}

/** Summarize `INFO` telemetry returned by ZKTeco hardware (`~DeviceName=...`, `FWVersion=...`). */
export function extractDeviceInfoSummary(body: string): string | null {
  const kv = new Map<string, string>();
  for (const rawLine of body.split(/\r?\n|&/)) {
    const line = rawLine.trim();
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = line.slice(0, eqIdx).trim().replace(/^~/, "").toLowerCase();
    const v = line.slice(eqIdx + 1).trim();
    if (k && v && !kv.has(k)) kv.set(k, v);
  }

  const parts: string[] = [];
  const name = kv.get("devicename") ?? kv.get("devicetype");
  const fw = kv.get("fwversion") ?? kv.get("firmver") ?? kv.get("pushversion");
  const users = kv.get("usercount");
  const fps = kv.get("fpcount");
  const tx = kv.get("transactioncount");
  const ip = kv.get("ipaddress");

  if (name) parts.push(name);
  if (fw) parts.push(`FW ${fw}`);
  if (ip) parts.push(ip);
  if (users) parts.push(`Users: ${users}`);
  if (fps) parts.push(`FP: ${fps}`);
  if (tx) parts.push(`Logs: ${tx}`);

  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Verify shared `Comm_Key` / webhook secret when configured on non-ADMS readers
 * (Hikvision / Anviz / Suprema / Webhook). Standard ZKTeco ADMS pushes do not
 * transmit Comm_Key over HTTP, and `"0"` is ZKTeco's factory unauthenticated key.
 */
export function verifyTerminalCommKey({
  protocol,
  configuredCommKey,
  globalPushKey,
  query,
  headers,
}: {
  protocol: TerminalProtocol | string | null | undefined;
  configuredCommKey: string | null | undefined;
  globalPushKey?: string | null | undefined;
  query: URLSearchParams;
  headers: Headers;
}): boolean {
  if ((protocol ?? "ADMS").trim().toUpperCase() === "ADMS") return true;

  const terminalSecret = (configuredCommKey ?? "").trim();
  const hasTerminalSecret = Boolean(terminalSecret && terminalSecret !== "0");
  const envSecret = (globalPushKey ?? "").trim();
  if (!hasTerminalSecret && !envSecret) return true;

  const authHeader = headers.get("authorization") ?? "";
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const presented = (
    query.get("key") ??
    query.get("token") ??
    query.get("commKey") ??
    headers.get("x-comm-key") ??
    headers.get("x-api-key") ??
    headers.get("x-push-key") ??
    bearerMatch?.[1] ??
    ""
  ).trim();

  if (hasTerminalSecret && presented === terminalSecret) return true;
  if (envSecret && presented === envSecret) return true;
  return false;
}
