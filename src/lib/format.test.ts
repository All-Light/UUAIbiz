import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatDate,
  formatSEK,
  initials,
  normalizeTimeInput,
  parseLocalDate,
  timeAgo,
} from "./format";

describe("formatSEK", () => {
  it("groups thousands and rounds to whole kronor", () => {
    expect(formatSEK(1234.6)).toBe("1\u00a0235 SEK");
  });

  it.each([null, undefined, -0, NaN, Infinity])("formats %s as zero SEK", (amount) => {
    expect(formatSEK(amount)).toBe("0 SEK");
  });
});

describe("initials", () => {
  it("uses the first two words and handles blank names", () => {
    expect(initials("  Åsa   Öberg Nord  ")).toBe("ÅÖ");
    expect(initials("   ")).toBe("?");
  });
});

describe("date formatting", () => {
  it("interprets a date without a time as local midnight", () => {
    expect(parseLocalDate("2026-03-15")).toEqual(new Date(2026, 2, 15));
    expect(formatDate("2026-03-15")).toBe("2026-03-15");
  });

  it("preserves offsets on timestamps and has a fallback for missing dates", () => {
    expect(parseLocalDate("2026-03-15T10:00:00+02:00").toISOString()).toBe(
      "2026-03-15T08:00:00.000Z",
    );
    expect(formatDate(null)).toBe("—");
  });
});

describe("timeAgo", () => {
  afterEach(() => vi.useRealTimers());

  it("switches from relative time to a date after a week", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 20, 12));

    expect(timeAgo(new Date(2026, 0, 20, 11, 59, 30))).toBe("just now");
    expect(timeAgo(new Date(2026, 0, 20, 11, 59))).toBe("1m ago");
    expect(timeAgo(new Date(2026, 0, 20, 11))).toBe("1h ago");
    expect(timeAgo(new Date(2026, 0, 19, 12))).toBe("1d ago");
    expect(timeAgo(new Date(2026, 0, 13, 12))).toBe("2026-01-13");
  });
});

describe("normalizeTimeInput", () => {
  it.each([
    [" 9:05 ", "09:05"],
    ["1630", "16:30"],
    ["16.30", "16:30"],
    ["16:30:00", "16:30"],
    [" ", ""],
    ["24:00", null],
    ["12:60", null],
    ["9am", null],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeTimeInput(input)).toBe(expected);
  });
});
