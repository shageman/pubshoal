// Every time shows in the configured zone (`TIMEZONE`), never the container's.
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(kind: "dateTime" | "dateTimeZone" | "day", timeZone: string): Intl.DateTimeFormat {
  const key = `${kind}\n${timeZone}`;
  let f = formatters.get(key);
  if (!f) {
    const options: Intl.DateTimeFormatOptions = { year: "numeric", month: "long", day: "numeric", timeZone };
    if (kind !== "day") { options.hour = "numeric"; options.minute = "2-digit"; }
    if (kind === "dateTimeZone") options.timeZoneName = "short";
    f = new Intl.DateTimeFormat("en-US", options);
    formatters.set(key, f);
  }
  return f;
}

const parse = (value: string): Date | null => {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** "October 9, 2026 at 4:00 AM" in `timeZone`, with the zone name when asked; the text itself when it is not a time. */
export function formatDateTime(value: string, timeZone: string, withZone = false): string {
  const d = parse(value);
  return d ? formatter(withZone ? "dateTimeZone" : "dateTime", timeZone).format(d) : value;
}

/** "October 09, 2026" of a time in `timeZone`, the day zero-padded like the site's own dates. */
export function formatDate(value: string, timeZone: string): string {
  const d = parse(value);
  return d ? formatter("day", timeZone).formatToParts(d).map((p) => (p.type === "day" ? p.value.padStart(2, "0") : p.value)).join("") : value;
}

/** "October 9, 2026" of a calendar date like 2026-10-09, which has no zone. */
export function formatPlainDate(value: string): string {
  const d = parse(value);
  return d ? formatter("day", "UTC").format(d) : value;
}
