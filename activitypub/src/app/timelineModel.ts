import type { FollowerEntry } from "../following/followers.ts";
import type { StarredEntry, TimelineEntry } from "../following/store.ts";

const DAY = 86_400_000;
/** Nothing older is shown, on the main page or on week pages. */
const WINDOW_DAYS = 30;

const time = (value: string | null | undefined): number => (value ? Date.parse(value) : NaN);
const parses = (value: string | null | undefined): value is string => !!value && !Number.isNaN(time(value)) && realDate(value);

/** True unless a day-of-month rolled over (2026-02-30), which Date.parse accepts for some formats. */
function realDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!m) return true;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/** ISO week of a time, as `%G-W%V` in UTC. */
export function isoWeek(ms: number): string {
  const d = new Date(ms);
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday); // the Thursday of this week decides the year
  const year = day.getUTCFullYear();
  const week = Math.ceil(((day.getTime() - Date.UTC(year, 0, 1)) / DAY + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

const newestFirst = <T extends TimelineEntry>(entries: T[]): T[] =>
  [...entries].sort((a, b) =>
    b.received_at.localeCompare(a.received_at) || b.published.localeCompare(a.published) || b.id.localeCompare(a.id));

export interface TimelineInput {
  entries: TimelineEntry[];
  starred: StarredEntry[];
  followers: FollowerEntry[];
  now: Date;
}

/**
 * The timeline of followed accounts as the Social tab shows it (a port of the site's Posts::Timeline).
 * Entries whose received_at does not parse are left out; a published time that does not parse
 * falls back to received_at, because the page formats it.
 */
export function buildTimeline({ entries: rawEntries, starred: rawStarred, followers: rawFollowers, now }: TimelineInput) {
  const clean = <T extends TimelineEntry>(list: T[]): T[] =>
    list.filter((e) => parses(e.received_at)).map((e) => (parses(e.published) ? e : { ...e, published: e.received_at }));
  const entries = newestFirst(clean(rawEntries));
  const starred = newestFirst(clean(rawStarred));
  const followers = rawFollowers.map((f) => (parses(f.since) ? f : { ...f, since: null }));
  const starredIds = new Set(starred.map((e) => e.id));
  const at = now.getTime();
  const received = (e: TimelineEntry) => time(e.received_at);

  const sections = (): [string, TimelineEntry[]][] => {
    const recent = entries.filter((e) => received(e) >= at - 14 * DAY);
    return [
      ["Last 7 days", recent.filter((e) => received(e) >= at - 7 * DAY)],
      ["The week before", recent.filter((e) => received(e) < at - 7 * DAY)],
    ];
  };
  /** Older than two weeks but within the window, by ISO week, newest week first. */
  const archive = (): Map<string, TimelineEntry[]> => {
    const weeks = new Map<string, TimelineEntry[]>();
    for (const e of entries) {
      if (received(e) >= at - 14 * DAY || received(e) < at - WINDOW_DAYS * DAY) continue;
      const key = isoWeek(received(e));
      weeks.set(key, [...(weeks.get(key) ?? []), e]);
    }
    return weeks;
  };
  return {
    entries,
    starred,
    followers,
    sections,
    archive,
    week: (key: string) => archive().get(key),
    /** Starred entries the main page's sections do not show: older ones, however old, and ones the service has since pruned. */
    earlierStarred: () => {
      const shown = new Set(sections().flatMap(([, list]) => list.map((e) => e.id)));
      return starred.filter((e) => !shown.has(e.id));
    },
    isStarred: (entry: { id: string }) => starredIds.has(entry.id),
    hidden: (entry: TimelineEntry) => (entry.content_warning ?? "").trim() !== "" || entry.sensitive === true,
    latestReceived: entries[0]?.received_at ?? null,
    /** Newest follow time, for counting new followers (ISO 8601 UTC strings compare in time order). */
    latestFollowerSince: followers.reduce<string | null>((latest, f) => (f.since && (!latest || f.since > latest) ? f.since : latest), null),
  };
}

export type Timeline = ReturnType<typeof buildTimeline>;
