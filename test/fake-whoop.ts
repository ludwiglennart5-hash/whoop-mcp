/** A stand-in for WHOOP with made-up data. It rotates tokens and pages lists as WHOOP does. */

import { vi } from "vitest";
import type { Cycle, Recovery, Sleep, Workout } from "../src/whoop";

export const OWNER = 1001;
const API = "https://api.prod.whoop.com";
const HOUR = 3_600_000;

interface Grant {
  userId: number;
  access: string;
  refresh: string;
}

export class FakeWhoop {
  /** Who signs in when the browser is sent to WHOOP. */
  userId = OWNER;
  cycles: Cycle[] = [];
  recoveries: (Recovery & { start: string })[] = [];
  sleeps: Sleep[] = [];
  workouts: Workout[] = [];
  requests: { method: string; path: string; params: URLSearchParams }[] = [];
  refreshes = 0;
  revocations: string[] = [];
  /** Set to hold token refreshes until the promise settles. */
  holdRefresh: Promise<unknown> | null = null;
  /** Set to answer data requests with a failure. */
  failWith: (() => Response) | null = null;
  refreshFailure: (() => Response) | null = null;
  #grants: Grant[] = [];
  #count = 0;

  install(): this {
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      this.#handle(new Request(input, init))
    );
    return this;
  }

  grant(userId = this.userId): Grant {
    const n = ++this.#count;
    const grant = { userId, access: `access-${n}`, refresh: `refresh-${n}` };
    this.#grants.push(grant);
    return grant;
  }

  /** Makes WHOOP reject every access token until the next refresh. */
  expireAccessTokens(): void {
    for (const grant of this.#grants) grant.access = `expired-${grant.access}`;
  }

  isLive(accessToken: string): boolean {
    return this.#grants.some(({ access }) => access === accessToken);
  }

  async #handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== API) throw new Error(`Unexpected request to ${url.origin}`);
    this.requests.push({ method: request.method, path: url.pathname, params: url.searchParams });
    if (url.pathname === "/oauth/oauth2/token") return this.#token(new URLSearchParams(await request.text()));

    const access = request.headers.get("Authorization")?.replace("Bearer ", "");
    const grant = this.#grants.find((item) => item.access === access);
    if (!grant) return new Response(null, { status: 401 });
    const path = url.pathname.replace("/developer/v2", "");
    if (request.method === "DELETE" && path === "/user/access") {
      this.revocations.push(grant.access);
      this.#grants = this.#grants.filter(({ userId }) => userId !== grant.userId);
      return new Response(null, { status: 204 });
    }
    if (path === "/user/profile/basic") return Response.json({ user_id: grant.userId });
    if (this.failWith) return this.failWith();
    switch (path) {
      case "/cycle":
        return this.#page(this.cycles, url);
      case "/recovery":
        return this.#page(this.recoveries, url);
      case "/activity/sleep":
        return this.#page(this.sleeps, url);
      case "/activity/workout":
        return this.#page(this.workouts, url);
    }
    return new Response(null, { status: 404 });
  }

  async #token(form: URLSearchParams): Promise<Response> {
    if (form.get("client_secret") !== "test-client-secret") {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }
    let userId = this.userId;
    if (form.get("grant_type") === "refresh_token") {
      this.refreshes++;
      if (this.refreshFailure) return this.refreshFailure();
      const old = this.#grants.find(({ refresh }) => refresh === form.get("refresh_token"));
      if (!old) return Response.json({ error: "invalid_grant" }, { status: 400 });
      this.#grants = this.#grants.filter((item) => item !== old);
      userId = old.userId;
    }
    const grant = this.grant(userId);
    if (form.get("grant_type") === "refresh_token") await this.holdRefresh;
    return Response.json({
      access_token: grant.access,
      refresh_token: grant.refresh,
      expires_in: 3600,
      token_type: "bearer"
    });
  }

  #page(records: { start: string; end?: string | null }[], url: URL): Response {
    const limit = Number(url.searchParams.get("limit") ?? 10);
    if (limit > 25) return new Response(null, { status: 400 });
    const start = Date.parse(url.searchParams.get("start") ?? "1970-01-01T00:00:00Z");
    const end = Date.parse(url.searchParams.get("end") ?? "2999-01-01T00:00:00Z");
    const matching = records
      .filter((r) => (r.end ? Date.parse(r.end) : Infinity) >= start && Date.parse(r.start) < end)
      .sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
    const from = Number(url.searchParams.get("nextToken") ?? 0);
    const next = from + limit;
    return Response.json({
      records: matching.slice(from, next),
      ...(next < matching.length ? { next_token: String(next) } : {})
    });
  }

  /** Adds a cycle with its night of sleep and recovery. `bedtime` includes the UTC offset. */
  addDay(bedtime: string, options: DayOptions = {}): Cycle {
    const offset = bedtime.slice(-6);
    const start = new Date(bedtime);
    const wake = new Date(start.getTime() + 8 * HOUR);
    const id = this.cycles.length + 1;
    const cycle: Cycle = {
      id,
      start: start.toISOString(),
      ...(options.open ? {} : { end: new Date(start.getTime() + 24 * HOUR).toISOString() }),
      timezone_offset: offset,
      ...scored(options.cycleState, {
        strain: options.strain ?? 10.04,
        kilojoule: 8368,
        average_heart_rate: 70,
        max_heart_rate: 160
      })
    };
    this.cycles.push(cycle);
    if (options.recovery !== false) {
      this.recoveries.push({
        cycle_id: id,
        start: cycle.start,
        ...scored(options.recoveryState, {
          user_calibrating: false,
          recovery_score: options.score ?? 60,
          resting_heart_rate: 52,
          hrv_rmssd_milli: 61.26,
          spo2_percentage: 96.4,
          skin_temp_celsius: 33.7
        })
      });
    }
    if (options.sleep !== false) this.addSleep(id, start, wake, offset, false, options.sleepState);
    return cycle;
  }

  addSleep(cycleId: number, start: Date, end: Date, offset: string, nap: boolean, state = "SCORED") {
    const length = end.getTime() - start.getTime();
    this.sleeps.push({
      cycle_id: cycleId,
      start: start.toISOString(),
      end: end.toISOString(),
      timezone_offset: offset,
      nap,
      ...scored(state, {
        stage_summary: {
          total_in_bed_time_milli: length,
          total_awake_time_milli: length / 8,
          total_light_sleep_time_milli: length / 2,
          total_slow_wave_sleep_time_milli: length / 8,
          total_rem_sleep_time_milli: length / 4,
          disturbance_count: 5
        },
        sleep_needed: {
          baseline_milli: 8 * HOUR,
          need_from_sleep_debt_milli: HOUR / 2,
          need_from_recent_strain_milli: HOUR / 4,
          need_from_recent_nap_milli: -HOUR / 4
        },
        respiratory_rate: 15.52,
        sleep_performance_percentage: 82,
        sleep_consistency_percentage: 74,
        sleep_efficiency_percentage: 87.5
      })
    });
  }

  addWorkout(start: string, minutes: number, sport = "running", state = "SCORED") {
    this.workouts.push({
      start: new Date(start).toISOString(),
      end: new Date(Date.parse(start) + minutes * 60_000).toISOString(),
      timezone_offset: start.slice(-6),
      sport_name: sport,
      ...scored(state, {
        strain: 8.21,
        average_heart_rate: 140,
        max_heart_rate: 171,
        kilojoule: 2092,
        zone_durations: {
          zone_zero_milli: 0,
          zone_one_milli: 5 * 60_000,
          zone_two_milli: 10 * 60_000,
          zone_three_milli: 20 * 60_000,
          zone_four_milli: 10 * 60_000,
          zone_five_milli: 0
        }
      })
    });
  }
}

interface DayOptions {
  open?: boolean;
  strain?: number;
  score?: number;
  recovery?: false;
  sleep?: false;
  cycleState?: string;
  recoveryState?: string;
  sleepState?: string;
}

/** Like WHOOP, leaves `score` out unless the record is scored. */
function scored<Score>(state = "SCORED", score: Score): { score_state: string; score?: Score } {
  return state === "SCORED" ? { score_state: state, score } : { score_state: state };
}
