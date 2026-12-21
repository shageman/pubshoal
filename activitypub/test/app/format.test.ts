import { describe, expect, it } from "vitest";
import { formatDate, formatDateTime, formatPlainDate } from "../../src/app/format.ts";

describe("time formatting follows the given zone, not the container's", () => {
  const t = "2026-12-08T05:00:00Z";
  it("formats a date-time in the zone", () => {
    expect(formatDateTime(t, "UTC")).toBe("December 8, 2026 at 5:00 AM");
    expect(formatDateTime(t, "America/Denver")).toBe("December 7, 2026 at 10:00 PM");
    expect(formatDateTime(t, "America/Denver", true)).toContain("MST");
  });
  it("formats a zero-padded date in the zone", () => {
    expect(formatDate("2026-10-09T03:00:00Z", "America/Denver")).toBe("October 08, 2026");
    expect(formatDate("2026-10-09T03:00:00Z", "UTC")).toBe("October 09, 2026");
  });
  it("leaves calendar dates and non-times alone", () => {
    expect(formatPlainDate("2026-10-09")).toBe("October 9, 2026");
    expect(formatDateTime("soon", "UTC")).toBe("soon");
  });
});
