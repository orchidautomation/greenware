/**
 * The board's one clock (ORCHID-304): every time it prints is local, from the machine's time zone (`TZ`), and
 * says which zone that is. `events.jsonl` keeps ISO UTC; only what the board shows is converted. The Now and
 * Log tabs both format through here, so they always show the same clock.
 */

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const pad = (n: number) => String(n).padStart(2, "0");

/** The time as a Date, or null when `ts` isn't a time the board can read. */
function parse(ts: string): Date | null {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Local `HH:MM`, or `HH:MM:SS` with `seconds`. An unreadable `ts` keeps its own clock text. */
export function localClock(ts: string, seconds = false): string {
  const d = parse(ts);
  if (!d) return ts.slice(11, seconds ? 19 : 16);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ""}`;
}

/** The local calendar day, `2026-11-29`, to tell whether two times fall on the same day here. */
export function localDayKey(ts: string): string | null {
  const d = parse(ts);
  return d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : null;
}

/** The local day as people read it: `Sun Nov 29`, with the year when it isn't this year. */
export function localDay(ts: string, now = Date.now()): string | null {
  const d = parse(ts);
  if (!d) return null;
  const day = `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === new Date(now).getFullYear() ? day : `${day} ${d.getFullYear()}`;
}

/** The local zone's short name at that moment: `EST` or `EDT`, `UTC`, `GMT+5:30` where there is no abbreviation. */
export function zoneName(ts: string | number = Date.now()): string {
  const d = typeof ts === "number" ? new Date(ts) : (parse(ts) ?? new Date());
  return new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(d).find((p) => p.type === "timeZoneName")?.value ?? "local";
}

/** Local `HH:MM` for a time today; `Sun Nov 29 22:07` for one on another day. */
export function localStamp(ts: string, now = Date.now()): string {
  const day = localDayKey(ts);
  return day && day !== localDayKey(new Date(now).toISOString()) ? `${localDay(ts, now)} ${localClock(ts)}` : localClock(ts);
}
