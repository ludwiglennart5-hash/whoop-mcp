import { reset } from "cloudflare:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tokenStore } from "../src/config";
import { createServer } from "../src/tools";
import { FakeWhoop, OWNER } from "./fake-whoop";
import { env, readRpc, toolRequest } from "./helpers";

let whoop: FakeWhoop;
beforeEach(async () => {
  await reset();
  vi.useFakeTimers({ toFake: ["Date"] });
  whoop = new FakeWhoop().install();
});
afterEach(() => {
  vi.useRealTimers();
});

async function at(time: string) {
  vi.setSystemTime(new Date(time));
  const grant = whoop.grant();
  await tokenStore(env).storeTokens(OWNER, {
    accessToken: grant.access,
    refreshToken: grant.refresh,
    expiresAt: Date.now() + 3_600_000
  });
}

async function callTool(name: string, args: object = {}) {
  const response = await createMcpHandler(() => createServer(env)).fetch(toolRequest(name, args));
  const { result } = await readRpc(response);
  return result as { isError?: boolean; content: { text: string }[] };
}

async function read(name: string, args: object = {}) {
  const { isError, content } = await callTool(name, args);
  const text = content[0]?.text ?? "";
  if (isError) throw new Error(text);
  return JSON.parse(text);
}

/** Nights starting at 23:00 Pacific, ending with the one in progress. March 8, 2026 is the DST change. */
function addPacificWeek() {
  for (const night of ["03", "04", "05", "06", "07"]) whoop.addDay(`2026-03-${night}T23:00:00-08:00`);
  for (const night of ["08", "09"]) whoop.addDay(`2026-03-${night}T23:00:00-07:00`, { open: night === "09" });
}

describe("tool list", () => {
  it("marks all five tools read-only", async () => {
    const request = toolRequest("", {});
    const response = await createMcpHandler(() => createServer(env)).fetch(
      new Request(request.url, {
        method: "POST",
        headers: request.headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      })
    );
    const { tools } = (await readRpc(response)).result;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual([
      "get_daily_summary",
      "get_recovery",
      "get_sleep",
      "get_activity",
      "get_trends"
    ]);
    for (const tool of tools) expect(tool.annotations.readOnlyHint).toBe(true);
  });
});

describe("days", () => {
  it("uses the owner's local day in Pacific time, across a DST change", async () => {
    addPacificWeek();
    await at("2026-03-10T20:00:00Z");
    const { days, missing_days } = await read("get_sleep", { start: "2026-03-07", end: "2026-03-09" });
    expect(days.map((d: any) => [d.date, d.start])).toEqual([
      ["2026-03-07", "2026-03-06 23:00"],
      ["2026-03-08", "2026-03-07 23:00"],
      ["2026-03-09", "2026-03-08 23:00"]
    ]);
    expect(missing_days).toEqual([]);
  });

  it("puts a late workout on the local day, not the UTC one", async () => {
    addPacificWeek();
    whoop.addWorkout("2026-03-07T21:30:00-08:00", 45); // Already March 8 in UTC.
    whoop.addWorkout("2026-03-08T21:30:00-07:00", 30, "yoga");
    await at("2026-03-10T20:00:00Z");
    const seventh = await read("get_daily_summary", { date: "2026-03-07" });
    expect(seventh.workouts).toMatchObject([{ sport: "running", start: "2026-03-07 21:30", duration: "45m" }]);
    const eighth = await read("get_daily_summary", { date: "2026-03-08" });
    expect(eighth.workouts).toMatchObject([{ sport: "yoga", start: "2026-03-08 21:30" }]);
  });

  it("gives a night that starts after midnight the same date", async () => {
    whoop.addDay("2026-03-05T00:45:00-08:00");
    await at("2026-03-10T20:00:00Z");
    const { days } = await read("get_recovery", { start: "2026-03-04", end: "2026-03-06" });
    expect(days.map((d: any) => d.date)).toEqual(["2026-03-05"]);
  });

  it("keeps today on the current cycle until the next sleep", async () => {
    addPacificWeek();
    await at("2026-03-11T07:30:00Z"); // 00:30 on March 11 in Pacific time.
    expect(await read("get_daily_summary")).toMatchObject({ date: "2026-03-10", in_progress: true });
    await expect(read("get_daily_summary", { date: "2026-03-11" })).rejects.toThrow(
      "WHOOP's current day is 2026-03-10"
    );
  });

  it("defaults to the last 7 days", async () => {
    addPacificWeek();
    await at("2026-03-10T20:00:00Z");
    const result = await read("get_recovery");
    expect(result).toMatchObject({ start: "2026-03-04", end: "2026-03-10", missing_days: [] });
    expect(result.days).toHaveLength(7);
  });

  it.each([
    [{ start: "2026-02-30" }, "isn't a valid date"],
    [{ start: "yesterday" }, "Use YYYY-MM-DD"],
    [{ start: "2026-03-05", end: "2026-03-01" }, "is after the end date"],
    [{ start: "2027-01-01" }, "in the future"],
    [{ start: "2025-12-01", end: "2026-03-01" }, "91 days, and the maximum is 90"],
    [{ start: "2025-11-01" }, "the maximum is 90"]
  ])("rejects %j", async (args, message) => {
    addPacificWeek();
    await at("2026-03-10T20:00:00Z");
    await expect(read("get_recovery", args)).rejects.toThrow(message);
  });
});

describe("pending and missing data", () => {
  beforeEach(async () => {
    whoop.addDay("2026-03-03T23:00:00-08:00", { score: 40 }); // March 4
    whoop.addDay("2026-03-04T23:00:00-08:00", {
      recoveryState: "PENDING_SCORE",
      sleepState: "PENDING_SCORE",
      cycleState: "PENDING_SCORE"
    }); // March 5
    // March 6 has no cycle at all.
    whoop.addDay("2026-03-06T23:00:00-08:00", { recoveryState: "UNSCORABLE" }); // March 7
    whoop.addDay("2026-03-07T23:00:00-08:00", { recovery: false, sleep: false }); // March 8
    whoop.addDay("2026-03-08T23:00:00-07:00", { score: 80, open: true, strain: 2 }); // March 9
    whoop.addWorkout("2026-03-05T12:00:00-08:00", 30, "running", "PENDING_SCORE");
    await at("2026-03-09T20:00:00Z");
  });

  it("says pending or missing instead of zero in a summary", async () => {
    const pending = await read("get_daily_summary", { date: "2026-03-05" });
    expect(pending).toMatchObject({
      recovery: "pending",
      sleep: { score: "pending" },
      strain: "pending",
      workouts: [{ sport: "running", score: "pending" }]
    });
    expect(await read("get_daily_summary", { date: "2026-03-06" })).toEqual({
      date: "2026-03-06",
      in_progress: false,
      recovery: "missing",
      sleep: "missing",
      strain: "missing",
      workouts: []
    });
  });

  it("lists missing days", async () => {
    const range = { start: "2026-03-04", end: "2026-03-09" };
    const recovery = await read("get_recovery", range);
    expect(recovery.missing_days).toEqual(["2026-03-06", "2026-03-08"]);
    expect(recovery.days).toContainEqual({ date: "2026-03-05", recovery: "pending" });
    expect(recovery.days).toContainEqual({ date: "2026-03-07", recovery: "unscorable" });
    expect((await read("get_sleep", range)).missing_days).toEqual(["2026-03-06", "2026-03-08"]);
    const activity = await read("get_activity", range);
    expect(activity.missing_days).toEqual(["2026-03-06"]);
    expect(activity.days.at(-1)).toMatchObject({ date: "2026-03-09", in_progress: true });
  });

  it("leaves them out of trend averages, along with strain still adding up", async () => {
    const { metrics } = await read("get_trends", { metrics: ["recovery_score", "strain"], days: 7 });
    expect(metrics.recovery_score).toMatchObject({
      average: 60,
      low: { value: 40, date: "2026-03-04" },
      high: { value: 80, date: "2026-03-09" },
      daily: { "2026-03-04": 40, "2026-03-05": "pending", "2026-03-07": "unscorable", "2026-03-09": 80 },
      missing_days: ["2026-03-03", "2026-03-06", "2026-03-08"]
    });
    expect(metrics.recovery_score.weekly).toEqual([
      { start: "2026-03-03", end: "2026-03-09", average: 60, days_counted: 2 }
    ]);
    expect(metrics.strain).toMatchObject({
      average: 10,
      low: { value: 10 },
      in_progress_not_averaged: "2026-03-09"
    });
    expect(metrics.strain.daily["2026-03-09"]).toBe(2);
  });

  it("gives null averages, not zero, when there is no data", async () => {
    whoop.cycles = [];
    const { metrics } = await read("get_trends", { metrics: ["hrv"], days: 7 });
    expect(metrics.hrv).toMatchObject({ average: null, low: null, high: null, daily: {} });
    expect(metrics.hrv.missing_days).toHaveLength(7);
  });

  it("gives null for a sensor the strap doesn't have", async () => {
    delete whoop.recoveries[0]!.score!.spo2_percentage;
    const { days } = await read("get_recovery", { start: "2026-03-04", end: "2026-03-04" });
    expect(days[0].spo2_pct).toBeNull();
  });
});

describe("units", () => {
  it("formats a day in readable units", async () => {
    addPacificWeek();
    whoop.addWorkout("2026-03-07T10:00:00-08:00", 45);
    whoop.addSleep(4, new Date("2026-03-07T14:00:00-08:00"), new Date("2026-03-07T14:40:00-08:00"), "-08:00", true);
    await at("2026-03-10T20:00:00Z");
    expect(await read("get_daily_summary", { date: "2026-03-07" })).toMatchObject({
      recovery: { recovery_score_pct: 60, hrv_ms: 61.3, resting_hr_bpm: 52, spo2_pct: 96.4, skin_temp_c: 33.7 },
      sleep: {
        end: "2026-03-07 07:00",
        asleep: "7h 0m",
        stages: { light: "4h 0m", deep: "1h 0m", rem: "2h 0m", awake: "1h 0m" },
        sleep_needed: "8h 30m",
        efficiency_pct: 88,
        consistency_pct: 74,
        respiratory_rate: 15.5
      },
      naps: [{ start: "2026-03-07 14:00", in_bed: "40m" }],
      strain: { strain: 10, energy_kcal: 2000, max_hr_bpm: 160 },
      workouts: [{ duration: "45m", strain: 8.2, energy_kcal: 500, hr_zones: { zone_3: "20m", zone_5: "0m" } }]
    });
    const range = { start: "2026-03-07", end: "2026-03-07" };
    expect(await read("get_sleep", range)).not.toHaveProperty("naps");
    const { naps } = await read("get_sleep", { ...range, include_naps: true });
    expect(naps).toMatchObject([{ date: "2026-03-07", asleep: "35m" }]);
  });
});

describe("90 days", () => {
  beforeEach(async () => {
    const last = Date.parse("2026-03-10T07:00:00Z");
    for (let i = 99; i >= 0; i--) {
      const start = new Date(last - i * 86_400_000);
      const offset = start < new Date("2026-03-08T10:00:00Z") ? "-08:00" : "-07:00";
      const local = new Date(start.getTime() + Number.parseInt(offset) * 3_600_000);
      const cycle = whoop.addDay(local.toISOString().slice(0, 19) + offset, { open: i === 0 });
      const nap = new Date(start.getTime() + 14 * 3_600_000);
      whoop.addSleep(cycle.id, nap, new Date(nap.getTime() + 1_800_000), offset, true);
    }
    await at("2026-03-10T20:00:00Z");
  });

  it("reads every page", async () => {
    const { start, end, metrics } = await read("get_trends", {
      metrics: ["recovery_score", "sleep_duration", "strain"],
      days: 90
    });
    expect([start, end]).toEqual(["2025-12-11", "2026-03-10"]);
    for (const metric of Object.values<any>(metrics)) {
      expect(Object.keys(metric.daily)).toHaveLength(90);
      expect(metric.missing_days).toEqual([]);
      expect(metric.weekly).toHaveLength(13);
    }
    const paths = whoop.requests.map(({ path }) => path);
    expect(paths.filter((path) => path.endsWith("/cycle"))).toHaveLength(4);
    expect(paths.filter((path) => path.endsWith("/sleep"))).toHaveLength(8);
    expect(whoop.requests.length).toBeLessThan(50);
  });

  it("stops with an error instead of passing the free plan's request limit", async () => {
    for (let i = 0; i < 1200; i++) {
      whoop.addWorkout(new Date(Date.parse("2026-03-09T08:00:00Z") - i * 6_000_000).toISOString().slice(0, 19) + "-08:00", 5);
    }
    await expect(read("get_activity", { start: "2025-12-15", end: "2026-03-10" })).rejects.toThrow(
      "Ask for a shorter one"
    );
    expect(whoop.requests.length).toBeLessThan(50);
  });

  it("rejects more than 90 days", async () => {
    await expect(read("get_trends", { days: 91 })).rejects.toThrow("maximum is 90 days");
  });
});

describe("errors", () => {
  beforeEach(async () => {
    addPacificWeek();
    await at("2026-03-10T20:00:00Z");
  });

  it("refreshes once and carries on when WHOOP rejects the token", async () => {
    whoop.expireAccessTokens();
    expect((await read("get_daily_summary")).date).toBe("2026-03-10");
    expect(whoop.refreshes).toBe(1);
  });

  it("says when to retry after a rate limit", async () => {
    whoop.failWith = () => new Response(null, { status: 429, headers: { "X-RateLimit-Reset": "12" } });
    await expect(read("get_recovery")).rejects.toThrow("Retry after 12 seconds");
  });

  it("says WHOOP is down", async () => {
    whoop.failWith = () => new Response("oops", { status: 502 });
    await expect(read("get_recovery")).rejects.toThrow("WHOOP is down");
  });

  it("says to reconnect once access is gone", async () => {
    whoop.expireAccessTokens();
    whoop.refreshFailure = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    await expect(read("get_recovery")).rejects.toThrow("needs to be reconnected");
    await expect(read("get_recovery")).rejects.toThrow("needs to be reconnected");
  });
});
