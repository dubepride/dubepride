import { test } from "node:test";
import assert from "node:assert/strict";

import {
  APP_TIMEZONE,
  appHourOf,
  appWeekdayIndex,
  dateKeyOf,
  formatClockTime,
  formatDateString,
  formatLongDate,
  formatPunchTime,
  formatTime12,
  formatWeekdayLong,
  parseAppDateKey,
  startOfTodayMs,
} from "../src/lib/format.ts";
import { addDays, buildDay, buildTimesheet, startOfWeekMs } from "../src/lib/timesheet.ts";
import type { EmployeePunchRow } from "../src/lib/types.ts";

test("Zimbabwe timezone (Africa/Harare CAT UTC+02:00) anchors midnight, weekday, and clock formatting", () => {
  assert.equal(APP_TIMEZONE, "Africa/Harare");

  // 2026-12-01 00:30:00 CAT (Tuesday) = 2026-11-30 22:30:00 UTC (Monday in UTC!)
  const afterCatMidnight = Date.parse("2026-11-30T22:30:00.000Z");
  assert.equal(dateKeyOf(afterCatMidnight), "2026-12-01");
  assert.equal(appWeekdayIndex(afterCatMidnight), 2); // Tuesday in Harare
  assert.equal(formatWeekdayLong(afterCatMidnight), "Tuesday");
  assert.equal(appHourOf(afterCatMidnight), 0.5);
  assert.equal(formatClockTime(afterCatMidnight), "00:30:00");
  assert.equal(formatPunchTime(afterCatMidnight), "2026-12-01 00:30:00");
  assert.equal(formatTime12(afterCatMidnight), "12:30 AM");
  assert.equal(
    startOfTodayMs(afterCatMidnight),
    Date.parse("2026-11-30T22:00:00.000Z")
  );
  assert.match(formatLongDate(new Date(afterCatMidnight)), /Tuesday, 01 December 2026/);

  // 2026-11-30 23:45:00 CAT (Monday) = 2026-11-30 21:45:00 UTC
  const beforeCatMidnight = Date.parse("2026-11-30T21:45:00.000Z");
  assert.equal(dateKeyOf(beforeCatMidnight), "2026-11-30");
  assert.equal(appWeekdayIndex(beforeCatMidnight), 1); // Monday
  assert.equal(
    startOfTodayMs(beforeCatMidnight),
    Date.parse("2026-11-29T22:00:00.000Z")
  );

  // Strict YYYY-MM-DD parsing
  assert.equal(
    parseAppDateKey("2026-12-01"),
    Date.parse("2026-11-30T22:00:00.000Z")
  );
  assert.equal(parseAppDateKey("2026-02-31"), null);
  assert.equal(formatDateString("2026-12-01"), "01 Dec");
});

test("Server arrival verdict at 08:22 CAT is +22 min late regardless of host process timezone", () => {
  const punch0822Cat = Date.parse("2026-11-19T06:22:00.000Z"); // 08:22:00 CAT
  const dayStartCat = startOfTodayMs(punch0822Cat);
  const shift0800Cat = dayStartCat + 8 * 3_600_000;
  const varianceMin = Math.round((punch0822Cat - shift0800Cat) / 60_000);
  assert.equal(varianceMin, 22);
  assert.equal(formatTime12(punch0822Cat), "08:22 AM");
});

test("timesheet helpers group Monday-Saturday weeks and labels identically in Zimbabwe time", () => {
  // Monday 2026-11-30 00:00:00 CAT (= Sunday 2026-11-29 22:00:00 UTC)
  const mon0000Cat = parseAppDateKey("2026-11-30")!;
  assert.equal(startOfWeekMs(mon0000Cat), mon0000Cat);
  assert.equal(addDays(mon0000Cat, 5), parseAppDateKey("2026-12-05")!);

  const punches: EmployeePunchRow[] = [
    {
      Log_ID: 1,
      Timestamp: Date.parse("2026-11-30T07:55:00+02:00"),
      Direction: "IN",
      Verify_Result: "Verified",
      ERP_Sync_Status: "Pending",
      Location_Name: "Belmont",
      Branch_Name: "Belmont",
    },
    {
      Log_ID: 2,
      Timestamp: Date.parse("2026-11-30T17:10:00+02:00"),
      Direction: "OUT",
      Verify_Result: "Verified",
      ERP_Sync_Status: "Pending",
      Location_Name: "Belmont",
      Branch_Name: "Belmont",
    },
  ];

  const day = buildDay(mon0000Cat, punches, Date.parse("2026-11-30T18:00:00+02:00"));
  assert.equal(day.dayName, "Monday");
  assert.equal(day.dateKey, "2026-11-30");
  assert.equal(day.punches[0].label, "Morning in");
  assert.equal(day.punches[1].label, "Knock off out");

  const weeks = buildTimesheet(punches, {
    fromMs: mon0000Cat,
    toMs: addDays(mon0000Cat, 6) - 1,
    now: Date.parse("2026-11-30T18:00:00+02:00"),
  });
  assert.equal(weeks.length, 1);
  assert.equal(weeks[0].days.length, 6);
  assert.equal(weeks[0].days[0].dayName, "Monday");
  assert.equal(weeks[0].totals.daysWorked, 1);
});
