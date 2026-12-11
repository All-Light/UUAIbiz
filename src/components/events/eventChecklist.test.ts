import { describe, expect, it } from "vitest";
import { checklistDueDate } from "./eventChecklist";

describe("checklistDueDate", () => {
  it.each([
    ["2026-01-04", -7, "2025-12-28"],
    ["2026-01-31", 0, "2026-01-31"],
    ["2026-01-31", 3, "2026-02-03"],
    ["2028-03-01", -1, "2028-02-29"],
  ])("offsets %s by %i calendar days", (date, offset, expected) => {
    expect(checklistDueDate(date, offset)).toBe(expected);
  });
});
