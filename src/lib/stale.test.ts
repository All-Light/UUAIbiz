import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { daysSinceContact, isStale, lastTouchedAt } from "./stale";

describe("stale companies", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 20, 12));
  });

  afterEach(() => vi.useRealTimers());

  it.each([
    ["2026-01-07", false],
    ["2026-01-06", true],
    ["2026-01-05", true],
  ])("checks the 14-day threshold for contact on %s", (last_contact_date, stale) => {
    expect(isStale({ status: "Contacted", last_contact_date })).toBe(stale);
  });

  it.each(["Contacted", "Discussing", "Negotiating", "On hold"])(
    "flags an overdue relationship in status %s",
    (status) => {
      expect(isStale({ status, last_contact_date: "2026-01-01" })).toBe(true);
    },
  );

  it.each(["Declined", "Completed", null])("skips status %s", (status) => {
    expect(isStale({ status, last_contact_date: "2026-01-01" })).toBe(false);
  });

  it("falls back to the creation date when no contact is logged", () => {
    const company = { status: "Contacted", created_at: "2026-01-06T16:30:00Z" };

    expect(isStale(company)).toBe(true);
    expect(isStale({ ...company, last_contact_date: "2026-01-19" })).toBe(false);
  });

  it("returns no age for missing or unparseable dates", () => {
    expect(daysSinceContact({})).toBeNull();
    expect(daysSinceContact({ last_contact_date: "invalid" })).toBeNull();
  });
});

describe("lastTouchedAt", () => {
  it("keeps the edit timestamp when a contact is logged on the same day", () => {
    const editedAt = new Date(2026, 0, 20, 15).toISOString();

    expect(lastTouchedAt({ updated_at: editedAt, last_contact_date: "2026-01-20" })).toBe(
      Date.parse(editedAt),
    );
  });

  it("uses the creation timestamp if the other dates are missing or invalid", () => {
    const createdAt = "2026-01-06T16:30:00Z";

    expect(lastTouchedAt({ created_at: createdAt, last_contact_date: "invalid" })).toBe(
      Date.parse(createdAt),
    );
    expect(lastTouchedAt({})).toBe(0);
  });
});
