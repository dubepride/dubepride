/**
 * Isomorphic formatting & Zimbabwe-timezone helpers — safe to import from
 * server components, client components, API routes, and unit tests.
 *
 * All timestamps throughout BioBridge are stored as UTC epoch milliseconds.
 * Every boundary, clock readout, shift check, and day key is anchored to
 * `Africa/Harare` (CAT, UTC+02:00, no DST) so serverless hosts running in
 * UTC evaluate identical dates and attendance verdicts as Zimbabwe offices.
 */

export const APP_TIMEZONE = "Africa/Harare";
export const APP_TZ_OFFSET_MS = 2 * 60 * 60_000;

const MONTHS_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const WEEKDAYS_LONG = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/** Shift epoch ms by +02:00 so Date.prototype.getUTC* reads Zimbabwe wall-clock components. */
function appLocalDate(ms: number): Date {
  return new Date(ms + APP_TZ_OFFSET_MS);
}

/** Pad a number to two digits: 7 → "07". */
export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Weekday index in Zimbabwe time (`0 = Sunday` … `6 = Saturday`). */
export function appWeekdayIndex(ms: number): number {
  return appLocalDate(ms).getUTCDay();
}

/** Fractional wall-clock hour in Zimbabwe time (`13:45` → `13.75`). */
export function appHourOf(ms: number): number {
  const d = appLocalDate(ms);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

/** Full English weekday name in Zimbabwe time (`"Monday"` …). */
export function formatWeekdayLong(ms: number): string {
  return WEEKDAYS_LONG[appWeekdayIndex(ms)];
}

/**
 * Parse a strict `"YYYY-MM-DD"` calendar key into `00:00:00` Zimbabwe time
 * as UTC epoch milliseconds (`null` for malformed or impossible dates like `2026-02-31`).
 */
export function parseAppDateKey(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) return null;
  const ms =
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - APP_TZ_OFFSET_MS;
  if (!Number.isFinite(ms) || dateKeyOf(ms) !== trimmed) return null;
  return ms;
}

/** Start of the current Zimbabwe calendar day (00:00:00 CAT) as UTC epoch ms. */
export function startOfTodayMs(now: number = Date.now()): number {
  const d = appLocalDate(now);
  return (
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) -
    APP_TZ_OFFSET_MS
  );
}

/** 24-hour wall clock in CAT: "14:03:07". Used by the master clock. */
export function formatClockTime(input: Date | number): string {
  const ms = input instanceof Date ? input.getTime() : input;
  const d = appLocalDate(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(
    d.getUTCSeconds()
  )}`;
}

/** Feed timestamps in CAT: "08:02:07 AM". */
export function formatFeedTime(ms: number): string {
  const d = appLocalDate(ms);
  const h = d.getUTCHours();
  const ampm = h < 12 ? "AM" : "PM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${pad2(h12)}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} ${ampm}`;
}

/** Human date line under the master clock in Africa/Harare: "Wednesday, 07 October 2026". */
export function formatLongDate(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "2-digit",
    month: "long",
    year: "numeric",
    timeZone: APP_TIMEZONE,
  }).format(date);
}

/** Compact timestamp for tables in CAT: "07 Oct, 14:03". */
export function formatDateTime(ms: number): string {
  const d = appLocalDate(ms);
  const day = pad2(d.getUTCDate());
  const month = MONTHS_SHORT[d.getUTCMonth()];
  return `${day} ${month}, ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

/** Date only in CAT: "07 Oct". */
export function formatDate(ms: number): string {
  const d = appLocalDate(ms);
  const day = pad2(d.getUTCDate());
  const month = MONTHS_SHORT[d.getUTCMonth()];
  return `${day} ${month}`;
}

/** "YYYY-MM-DD" string → "07 Oct" (timezone-independent). */
export function formatDateString(ymd: string): string {
  const ms = parseAppDateKey(ymd);
  if (ms === null) return ymd;
  return formatDate(ms);
}

/** ERP-facing punch time in Zimbabwe local time: "2026-10-07 08:02:07". */
export function formatPunchTime(ms: number): string {
  const d = appLocalDate(ms);
  return (
    `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
  );
}

/** Relative age for "last ping" cells: "12s ago" / "4m ago" / "3h ago". */
export function formatRelative(ms: number | null, now: number = Date.now()): string {
  if (ms === null || ms === undefined) return "never";
  const delta = Math.max(0, now - ms);
  const s = Math.floor(delta / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** "AO" for "Amara Okafor" — feed avatars. */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/* ------------------------------------------------------------------ */
/* Phase 2 helpers — timesheets & multi-punch presentation             */
/* ------------------------------------------------------------------ */

/** Timesheet clock cells in CAT: "08:02 AM" (seconds omitted for readability). */
export function formatTime12(ms: number): string {
  const d = appLocalDate(ms);
  const h = d.getUTCHours();
  const ampm = h < 12 ? "AM" : "PM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${pad2(h12)}:${pad2(d.getUTCMinutes())} ${ampm}`;
}

/** Worked durations: "7h 42m", "45m", "0h 00m". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0h 00m";
  const totalMin = Math.floor(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h}h ${pad2(m)}m`;
}

/** Compact date label used in tables/timesheets in CAT: "07 Oct". */
export function formatDayLabel(d: Date): string {
  return formatDate(d.getTime());
}

/** Day key safe for grouping across any server timezone (CAT): "2026-10-07". */
export function dateKeyOf(ms: number): string {
  const d = appLocalDate(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}
