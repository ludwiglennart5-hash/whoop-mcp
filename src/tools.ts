import { McpServer } from "@modelcontextprotocol/server";
// Not `import { z }`: that form bundles all of Zod, including every translation.
import * as z from "zod";
import type { Env } from "./config";
import {
  cycleDay,
  formatDay,
  loadCycles,
  localDay,
  MAX_DAYS,
  planRange,
  type CycleDays,
  type Request as RangeRequest
} from "./days";
import { formatRecovery, formatSleep, formatStrain, formatWorkout } from "./format";
import { buildTrend, METRIC_NAMES, METRICS } from "./trends";
import { ToolError, WhoopClient, type Cycle, type Recovery, type Sleep, type Workout } from "./whoop";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

const INSTRUCTIONS = `Read-only WHOOP data for one person.
Dates are WHOOP days in the owner's local time. A WHOOP day runs from one night's sleep to the next and has the date the owner woke up on.
"pending" means WHOOP hasn't finished scoring, "unscorable" means it couldn't, and null means it has no such reading. None of these are zero.
Days with no record are in missing_days and aren't part of any average. "in_progress" marks a day whose strain is still adding up.`;

const date = (what: string) => z.string().optional().describe(`${what}, as YYYY-MM-DD.`);
const range = {
  start: date("First day. Defaults to 6 days before the end"),
  end: date("Last day, included. Defaults to today")
};

// Built once at startup, because a new server is made for every request.
const SUMMARY_INPUT = z.object({ date: date("The day. Defaults to today") });
const RANGE_INPUT = z.object(range);
const SLEEP_INPUT = z.object({
  ...range,
  include_naps: z.boolean().default(false).describe("Also return naps.")
});
const TRENDS_INPUT = z.object({
  metrics: z
    .array(z.enum(METRIC_NAMES))
    .min(1)
    .default(["recovery_score", "hrv", "resting_hr", "sleep_duration", "strain"]),
  days: z
    .number()
    .int()
    .min(7, "The minimum is 7 days.")
    .max(MAX_DAYS, `The maximum is ${MAX_DAYS} days. Ask for a shorter range.`)
    .default(30)
    .describe("How many days back to look, including today.")
});

type Tool = (client: WhoopClient, now: number) => Promise<unknown>;

export function createServer(env: Env, newClient = () => new WhoopClient(env)): McpServer {
  const run = (tool: Tool) => runTool(newClient, tool);
  const server = new McpServer({ name: "whoop", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "get_daily_summary",
    {
      title: "WHOOP daily summary",
      description: "Recovery, sleep, strain and workouts for one WHOOP day. Best for questions about today.",
      inputSchema: SUMMARY_INPUT,
      annotations: READ_ONLY
    },
    ({ date }) => run((client, now) => dailySummary(client, now, date))
  );

  server.registerTool(
    "get_recovery",
    {
      title: "WHOOP recovery",
      description: `Daily recovery score, HRV, resting heart rate, blood oxygen and skin temperature. Up to ${MAX_DAYS} days.`,
      inputSchema: RANGE_INPUT,
      annotations: READ_ONLY
    },
    (input) => run((client, now) => recovery(client, now, { ...input, days: 7 }))
  );

  server.registerTool(
    "get_sleep",
    {
      title: "WHOOP sleep",
      description: `Sleep stages, sleep needed, efficiency, consistency and respiratory rate for each night. Up to ${MAX_DAYS} days.`,
      inputSchema: SLEEP_INPUT,
      annotations: READ_ONLY
    },
    ({ include_naps, ...input }) =>
      run((client, now) => sleep(client, now, { ...input, days: 7 }, include_naps))
  );

  server.registerTool(
    "get_activity",
    {
      title: "WHOOP strain and workouts",
      description: `Daily strain, plus each workout's sport, duration, strain, heart rate and time in heart rate zones. Up to ${MAX_DAYS} days.`,
      inputSchema: RANGE_INPUT,
      annotations: READ_ONLY
    },
    (input) => run((client, now) => activity(client, now, { ...input, days: 7 }))
  );

  server.registerTool(
    "get_trends",
    {
      title: "WHOOP trends",
      description:
        "Daily values, weekly averages, low and high for chosen metrics over the last 7 to 90 days. Best for questions about change over time.",
      inputSchema: TRENDS_INPUT,
      annotations: READ_ONLY
    },
    ({ metrics, days }) => run((client, now) => trends(client, now, metrics, days))
  );

  return server;
}

async function runTool(newClient: () => WhoopClient, tool: Tool) {
  try {
    const result = await tool(newClient(), Date.now());
    return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
  } catch (error) {
    const text =
      error instanceof ToolError
        ? error.message
        : "The connector hit an unexpected problem. Try again; if it keeps happening, the connector may need an update.";
    return { isError: true, content: [{ type: "text" as const, text }] };
  }
}

async function dailySummary(client: WhoopClient, now: number, date?: string) {
  const plan = planRange({ start: date, end: date, days: 1 }, now);
  const [loaded, recoveries, sleeps, workouts] = await Promise.all([
    loadCycles(client, plan, now),
    client.list("/recovery", plan.window),
    client.list("/activity/sleep", plan.window),
    client.list("/activity/workout", plan.window)
  ]);
  const { cycles = [], main: cycle } = loaded.days[0] ?? {};
  const recovery = cycle && byCycle(recoveries).get(cycle.id);
  const night = cycle && mainSleeps(sleeps).get(cycle.id);
  const ids = new Set(cycles.map(({ id }) => id));
  const naps = sleeps.filter((sleep) => sleep.nap && ids.has(sleep.cycle_id));
  return {
    date: formatDay(loaded.range.first),
    in_progress: cycle !== undefined && !cycle.end,
    recovery: recovery ? formatRecovery(recovery) : "missing",
    sleep: night ? formatSleep(night) : "missing",
    ...(naps.length ? { naps: naps.map(formatSleep) } : {}),
    strain: cycle ? formatStrain(cycle) : "missing",
    workouts: (groupWorkouts(workouts, loaded).get(loaded.range.first) ?? []).map(formatWorkout)
  };
}

async function recovery(client: WhoopClient, now: number, request: RangeRequest) {
  const plan = planRange(request, now);
  const [loaded, records] = await Promise.all([
    loadCycles(client, plan, now),
    client.list("/recovery", plan.window)
  ]);
  const recoveries = byCycle(records);
  return listDays(loaded, (cycle) => {
    const record = recoveries.get(cycle.id);
    if (!record) return [];
    const values = formatRecovery(record);
    return [typeof values === "string" ? { recovery: values } : values];
  });
}

async function sleep(
  client: WhoopClient,
  now: number,
  request: RangeRequest,
  includeNaps: boolean
) {
  const plan = planRange(request, now);
  const [loaded, records] = await Promise.all([
    loadCycles(client, plan, now),
    client.list("/activity/sleep", plan.window)
  ]);
  const sleeps = Map.groupBy(records, ({ cycle_id }) => cycle_id);
  const inOrder = (cycle: Cycle, nap: boolean) =>
    (sleeps.get(cycle.id) ?? [])
      .filter((record) => record.nap === nap)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const nights = listDays(loaded, (cycle) => inOrder(cycle, false).map(formatSleep));
  if (!includeNaps) return nights;
  return { ...nights, naps: listDays(loaded, (cycle) => inOrder(cycle, true).map(formatSleep)).days };
}

async function activity(client: WhoopClient, now: number, request: RangeRequest) {
  const plan = planRange(request, now);
  const [loaded, records] = await Promise.all([
    loadCycles(client, plan, now),
    client.list("/activity/workout", plan.window)
  ]);
  const workouts = groupWorkouts(records, loaded);
  const days = loaded.days.flatMap(({ day, date, main: cycle }) => {
    const done = (workouts.get(day) ?? []).map(formatWorkout);
    if (!cycle && !done.length) return [];
    return [
      {
        date,
        ...(cycle && !cycle.end ? { in_progress: true } : {}),
        strain: cycle ? formatStrain(cycle) : "missing",
        workouts: done
      }
    ];
  });
  return { ...describeRange(loaded), days, missing_days: missingDays(loaded, ({ cycles }) => !cycles.length) };
}

async function trends(
  client: WhoopClient,
  now: number,
  metrics: (keyof typeof METRICS)[],
  days: number
) {
  const plan = planRange({ days }, now);
  const sources = new Set(metrics.map((name) => METRICS[name].from));
  const [loaded, recoveries, sleeps] = await Promise.all([
    loadCycles(client, plan, now),
    sources.has("recovery") ? client.list("/recovery", plan.window) : [],
    sources.has("sleep") ? client.list("/activity/sleep", plan.window) : []
  ]);
  const records = { recoveries: byCycle(recoveries), sleeps: mainSleeps(sleeps) };
  return {
    ...describeRange(loaded),
    metrics: Object.fromEntries(
      metrics.map((name) => [name, buildTrend(name, loaded, records)])
    )
  };
}

// --- Matching records to days ---

function describeRange({ range }: CycleDays) {
  return { start: formatDay(range.first), end: formatDay(range.last) };
}

function missingDays(loaded: CycleDays, isMissing: (day: CycleDays["days"][number]) => boolean) {
  return loaded.days.filter(isMissing).map(({ date }) => date);
}

/** One dated entry per record. Days that produce none are listed as missing. */
function listDays<Entry extends object>(loaded: CycleDays, entries: (cycle: Cycle) => Entry[]) {
  const found = loaded.days.map(({ date, cycles }) => ({
    date,
    entries: cycles.flatMap(entries)
  }));
  return {
    ...describeRange(loaded),
    days: found.flatMap(({ date, entries }) => entries.map((entry) => ({ date, ...entry }))),
    missing_days: found.filter(({ entries }) => !entries.length).map(({ date }) => date)
  };
}

function byCycle(records: Recovery[]): Map<number, Recovery> {
  return new Map(records.map((record) => [record.cycle_id, record]));
}

/** Each cycle's night of sleep: the longest one that isn't a nap. */
function mainSleeps(records: Sleep[]): Map<number, Sleep> {
  const length = (sleep: Sleep) => Date.parse(sleep.end) - Date.parse(sleep.start);
  const nights = new Map<number, Sleep>();
  for (const record of records) {
    if (record.nap) continue;
    const current = nights.get(record.cycle_id);
    if (!current || length(record) > length(current)) nights.set(record.cycle_id, record);
  }
  return nights;
}

/** A workout belongs to the cycle it started in, or to its local date if there was no cycle. */
function groupWorkouts(records: Workout[], loaded: CycleDays): Map<number, Workout[]> {
  const cycles = loaded.all.map((cycle) => ({
    day: cycleDay(cycle),
    start: Date.parse(cycle.start),
    end: cycle.end ? Date.parse(cycle.end) : Infinity
  }));
  const dayOf = (workout: Workout) => {
    const start = Date.parse(workout.start);
    const cycle = cycles.find((item) => start >= item.start && start < item.end);
    return cycle?.day ?? localDay(start, workout.timezone_offset);
  };
  const sorted = records.toSorted((a, b) => Date.parse(a.start) - Date.parse(b.start));
  return Map.groupBy(sorted, dayOf);
}
