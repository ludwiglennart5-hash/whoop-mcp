/**
 * Dates and WHOOP days.
 *
 * WHOOP counts in cycles, which run from falling asleep to falling asleep the next night. WHOOP's
 * docs don't say which date a cycle belongs to, so here it is the date you'd wake up on: the local
 * date eight hours after the cycle starts. Going to bed at 23:00 on Saturday or 01:00 on Sunday
 * both start Sunday. Local time always comes from the offset WHOOP recorded with each record,
 * which is what keeps daylight saving changes right.
 *
 * A "day" in this file is a whole number of days since 1970-01-01.
 */

import { ToolError, type Cycle, type WhoopClient, type Window } from "./whoop";

const MINUTE = 60_000;
const DAY = 86_400_000;
const WAKE_AFTER = 8 * 60 * MINUTE;
export const MAX_DAYS = 90;

export function parseDay(value: string): number {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  if (Number.isNaN(time) || formatDay(time / DAY) !== value) {
    throw new ToolError(`"${value}" isn't a valid date. Use YYYY-MM-DD, such as 2026-03-08.`);
  }
  return time / DAY;
}

export function formatDay(day: number): string {
  return new Date(day * DAY).toISOString().slice(0, 10);
}

function offsetMs(offset: string): number {
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(offset);
  if (!match) return 0; // "Z"
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return (match[1] === "-" ? -minutes : minutes) * MINUTE;
}

export function localDay(time: number, offset: string): number {
  return Math.floor((time + offsetMs(offset)) / DAY);
}

/** Local wall-clock time, such as "2026-03-08 06:45". */
export function localTime(iso: string, offset: string): string {
  return new Date(Date.parse(iso) + offsetMs(offset)).toISOString().slice(0, 16).replace("T", " ");
}

export function cycleDay(cycle: Cycle): number {
  return localDay(Date.parse(cycle.start) + WAKE_AFTER, cycle.timezone_offset);
}

export interface Range {
  first: number;
  last: number;
}

export interface Request {
  start?: string;
  end?: string;
  /** Range length when `start` is missing. */
  days: number;
}

export interface Plan {
  start?: number;
  end?: number;
  days: number;
  window: Window;
}

/**
 * Works out what to ask WHOOP for before the owner's time zone is known. The window is wide enough
 * for any offset; the extra records are dropped once each one's own day is known.
 */
export function planRange(request: Request, now: number): Plan {
  const start = request.start === undefined ? undefined : parseDay(request.start);
  const end = request.end === undefined ? undefined : parseDay(request.end);
  const utcDay = Math.floor(now / DAY);
  const [earliestToday, latestToday] = [utcDay - 2, utcDay + 1];

  const from = start ?? Math.min(end ?? earliestToday, earliestToday) - (request.days - 1);
  if (start !== undefined && end !== undefined && start > end) {
    throw new ToolError(`The start date ${request.start} is after the end date ${request.end}.`);
  }
  if (from > latestToday) throw new ToolError(`${formatDay(from)} is in the future.`);
  checkLength(from, Math.max(from, end ?? earliestToday));

  const reachesToday = end === undefined || end >= earliestToday;
  return {
    start,
    end,
    days: request.days,
    window: {
      start: new Date((from - 1) * DAY).toISOString(),
      ...(reachesToday ? {} : { end: new Date((end + 2) * DAY).toISOString() })
    }
  };
}

function checkLength(first: number, last: number): void {
  const length = last - first + 1;
  if (length > MAX_DAYS) {
    throw new ToolError(
      `That range is ${length} days, and the maximum is ${MAX_DAYS}. Ask for a shorter range, or split it into several calls.`
    );
  }
}

/**
 * The WHOOP day the owner is in now. Until WHOOP records the next sleep, that is still the cycle in
 * progress, even just after midnight.
 */
function currentDay(cycles: Cycle[], now: number): number {
  const latest = cycles.at(-1);
  if (!latest) return Math.floor(now / DAY);
  const calendar = localDay(now, latest.timezone_offset);
  const label = cycleDay(latest);
  return !latest.end && Math.abs(label - calendar) <= 1 ? label : calendar;
}

function resolveRange(plan: Plan, cycles: Cycle[], now: number): Range {
  const needsToday = plan.window.end === undefined;
  const today = needsToday ? currentDay(cycles, now) : Infinity;
  const last = Math.min(plan.end ?? today, today);
  const first = plan.start ?? last - (plan.days - 1);
  if (first > last) {
    throw new ToolError(
      `${formatDay(first)} hasn't started on WHOOP yet. WHOOP's current day is ${formatDay(today)}, and it lasts until your next recorded sleep.`
    );
  }
  checkLength(first, last);
  return { first, last };
}

export interface CycleDays {
  range: Range;
  /** Every cycle fetched, oldest first, including a few outside the range. */
  all: Cycle[];
  /** Each day in the range, oldest first. A day with no cycle has an empty list. */
  days: { day: number; date: string; cycles: Cycle[]; main: Cycle | undefined }[];
}

export async function loadCycles(client: WhoopClient, plan: Plan, now: number): Promise<CycleDays> {
  const all = await client.list("/cycle", plan.window);
  all.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const range = resolveRange(plan, all, now);
  const byDay = Map.groupBy(all, cycleDay);
  const days = [];
  for (let day = range.first; day <= range.last; day++) {
    const cycles = byDay.get(day) ?? [];
    days.push({ day, date: formatDay(day), cycles, main: mainCycle(cycles, now) });
  }
  return { range, all, days };
}

/** The cycle that stands for a day. There is nearly always one; if not, the longest wins. */
function mainCycle(cycles: Cycle[], now: number): Cycle | undefined {
  if (cycles.length < 2) return cycles[0];
  const length = (cycle: Cycle) => (cycle.end ? Date.parse(cycle.end) : now) - Date.parse(cycle.start);
  return cycles.toSorted((a, b) => length(b) - length(a))[0];
}
