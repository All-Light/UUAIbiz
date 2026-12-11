import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildICS } from "./ics";

describe("buildICS", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-10T12:34:56.789Z"));
  });

  afterEach(() => vi.useRealTimers());

  it("writes an all-day event with an exclusive end date and CRLF line endings", () => {
    const calendar = buildICS([{ id: "1", title: "Workshop", date: "2026-01-31" }]);

    expect(calendar.split("\r\n")).toEqual([
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//UUAIS//Business Hub//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      "BEGIN:VEVENT",
      "UID:1@uuais-business-hub",
      "DTSTAMP:20260110T123456Z",
      "DTSTART;VALUE=DATE:20260131",
      "DTEND;VALUE=DATE:20260201",
      "SUMMARY:Workshop",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ]);
  });

  it("gives timed meetings a one-hour duration across midnight", () => {
    const calendar = buildICS([{ id: "1", title: "Meeting", date: "2026-01-31", time: "23:30" }]);

    expect(calendar.split("\r\n")).toEqual(
      expect.arrayContaining(["DTSTART:20260131T233000", "DTEND:20260201T003000"]),
    );
  });

  it("escapes text fields while preserving the URL as a URI", () => {
    const calendar = buildICS([
      {
        id: "1",
        title: "Meet, greet; Q\\A",
        date: "2026-01-31",
        description: "First\r\nSecond\rThird\nFourth",
        url: "https://example.com/a,b;c",
      },
    ]);

    expect(calendar.split("\r\n")).toEqual(
      expect.arrayContaining([
        "SUMMARY:Meet\\, greet\\; Q\\\\A",
        "DESCRIPTION:First\\nSecond\\nThird\\nFourth",
        "URL:https://example.com/a,b;c",
        "LOCATION:https://example.com/a\\,b\\;c",
      ]),
    );
  });

  it("folds long UTF-8 lines without splitting a multibyte character", () => {
    const title = "Åäö".repeat(30);
    const calendar = buildICS([{ id: "1", title, date: "2026-01-31" }]);
    const encoder = new TextEncoder();

    expect(calendar).toContain("\r\n ");
    for (const line of calendar.split("\r\n")) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
    }
    expect(calendar.replaceAll("\r\n ", "").split("\r\n")).toContain(`SUMMARY:${title}`);
  });
});
