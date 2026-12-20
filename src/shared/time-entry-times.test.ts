import { describe, expect, it } from "vite-plus/test";
import {
  clockString,
  entryStartMinutes,
  parseClockTime,
  parseDurationInput,
  startEndToEntry,
  timerMinuteSeconds,
  timeWeekStart,
  timeEntryFormat,
  timeInvoiceFormat,
} from "./time-entry-times";

describe("parseClockTime", () => {
  it("reads 24-hour and AM/PM times", () => {
    expect(parseClockTime("09:30")).toBe(570);
    expect(parseClockTime("9:30")).toBe(570);
    expect(parseClockTime("930")).toBe(570);
    expect(parseClockTime("13:05")).toBe(785);
    expect(parseClockTime("9")).toBe(540);
    expect(parseClockTime("9am")).toBe(540);
    expect(parseClockTime("5:30 PM")).toBe(1050);
    expect(parseClockTime("12 AM")).toBe(0);
    expect(parseClockTime("12:15 p.m.")).toBe(735);
  });
  it("rejects anything else", () => {
    for (const v of ["", "25:00", "9:75", "13pm", "noon", null, undefined])
      expect(parseClockTime(v)).toBeNull();
  });
});

describe("startEndToEntry", () => {
  it("gives a local start and the seconds between", () => {
    expect(startEndToEntry("2026-03-02", "9:15", "11:45")).toEqual({
      startedAt: "2026-03-02T09:15:00",
      duration: 9000,
    });
  });
  it("needs an end after the start", () => {
    expect(startEndToEntry("2026-03-02", "10:00", "10:00")).toHaveProperty("error");
    expect(startEndToEntry("2026-03-02", "", "10:00")).toHaveProperty("error");
    expect(startEndToEntry("March 2", "9:00", "10:00")).toHaveProperty("error");
  });
});

describe("entryStartMinutes", () => {
  it("reads a local start as is, and converts a UTC timer start to the business timezone", () => {
    expect(entryStartMinutes("2026-03-02T09:15:00")).toBe(555);
    expect(entryStartMinutes("2026-03-02T14:15:00Z", "America/New_York")).toBe(555);
    expect(entryStartMinutes("2026-03-02")).toBeNull();
  });
  it("clockString wraps past midnight", () => {
    expect(clockString(555)).toBe("09:15");
    expect(clockString(1440 + 30)).toBe("00:30");
  });
});

it("formats default safely", () => {
  expect(timeEntryFormat("startEnd")).toBe("startEnd");
  expect(timeEntryFormat("x")).toBe("duration");
  expect(timeInvoiceFormat(undefined)).toBe("detailed");
  expect(timeInvoiceFormat("grouped")).toBe("grouped");
  expect(timeInvoiceFormat("summary")).toBeNull();
});

describe("parseDurationInput", () => {
  it("reads H:MM, decimals and 1h30m (#275)", () => {
    expect(parseDurationInput("1:30")).toBe(5400);
    expect(parseDurationInput("0:90")).toBe(5400);
    expect(parseDurationInput("1.5")).toBe(5400);
    expect(parseDurationInput("1h30m")).toBe(5400);
    expect(parseDurationInput("1h 30m")).toBe(5400);
    expect(parseDurationInput("2h")).toBe(7200);
    expect(parseDurationInput("45m")).toBe(2700);
    expect(parseDurationInput("90 min")).toBe(5400);
    expect(parseDurationInput("1.5h")).toBe(5400);
    expect(parseDurationInput("")).toBe(0);
    expect(parseDurationInput("abc")).toBeNull();
    expect(parseDurationInput("h")).toBeNull();
  });
});

describe("timer rounding and week start", () => {
  it("rounds a timer to the nearest minute, at least one", () => {
    expect(timerMinuteSeconds(89)).toBe(60);
    expect(timerMinuteSeconds(90)).toBe(120);
    expect(timerMinuteSeconds(5)).toBe(60);
  });
  it("reads the week start day, Sunday by default", () => {
    expect(timeWeekStart(1)).toBe(1);
    expect(timeWeekStart("6")).toBe(6);
    expect(timeWeekStart(undefined)).toBe(0);
    expect(timeWeekStart(9)).toBe(0);
  });
});
