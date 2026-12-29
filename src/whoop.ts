/** Reads WHOOP's API with the owner's token, following pagination to the end. */

import { tokenStore, type Env } from "./config";
import type { AccessToken } from "./token-store";
import { retryAfterSeconds, WHOOP_API } from "./whoop-auth";

interface Scorable<Score> {
  score_state: string;
  score?: Score;
}

export interface Cycle
  extends Scorable<{
    strain: number;
    kilojoule: number;
    average_heart_rate: number;
    max_heart_rate: number;
  }> {
  id: number;
  start: string;
  /** Absent while the cycle is in progress. */
  end?: string | null;
  timezone_offset: string;
}

export interface Recovery
  extends Scorable<{
    user_calibrating: boolean;
    recovery_score: number;
    resting_heart_rate: number;
    hrv_rmssd_milli: number;
    spo2_percentage?: number | null;
    skin_temp_celsius?: number | null;
  }> {
  cycle_id: number;
}

export interface Sleep
  extends Scorable<{
    stage_summary: {
      total_in_bed_time_milli: number;
      total_awake_time_milli: number;
      total_light_sleep_time_milli: number;
      total_slow_wave_sleep_time_milli: number;
      total_rem_sleep_time_milli: number;
      disturbance_count: number;
    };
    sleep_needed: {
      baseline_milli: number;
      need_from_sleep_debt_milli: number;
      need_from_recent_strain_milli: number;
      need_from_recent_nap_milli: number;
    };
    respiratory_rate?: number | null;
    sleep_performance_percentage?: number | null;
    sleep_consistency_percentage?: number | null;
    sleep_efficiency_percentage?: number | null;
  }> {
  cycle_id: number;
  start: string;
  end: string;
  timezone_offset: string;
  nap: boolean;
}

export interface Workout
  extends Scorable<{
    strain: number;
    average_heart_rate: number;
    max_heart_rate: number;
    kilojoule: number;
    zone_durations: Record<
      `zone_${"zero" | "one" | "two" | "three" | "four" | "five"}_milli`,
      number
    >;
  }> {
  start: string;
  end: string;
  timezone_offset: string;
  sport_name: string;
}

interface Records {
  "/cycle": Cycle;
  "/recovery": Recovery;
  "/activity/sleep": Sleep;
  "/activity/workout": Workout;
}

/** `end` is left out when the range runs up to now. */
export interface Window {
  start: string;
  end?: string;
}

/** An error whose message is written for the person using Claude. */
export class ToolError extends Error {}

const RECONNECT =
  "WHOOP needs to be reconnected. In Claude's connector settings, disconnect the WHOOP connector, then connect it and sign in again.";
const WHOOP_DOWN = "WHOOP is down or not responding. Try again in a few minutes.";

function rateLimited(seconds: number): ToolError {
  return new ToolError(`WHOOP's rate limit was reached. Retry after ${seconds} seconds.`);
}

/** Cloudflare's free plan allows 50 outgoing requests; this leaves some to spare. */
const MAX_REQUESTS = 45;
const TIMEOUT_MS = 15_000;

/** Make one per tool call: it counts requests and shares a token between them. */
export class WhoopClient {
  #store: ReturnType<typeof tokenStore>;
  #token: Promise<string> | null = null;
  #requests = 0;

  constructor(env: Env) {
    this.#store = tokenStore(env);
  }

  async list<Path extends keyof Records>(path: Path, window: Window): Promise<Records[Path][]> {
    const records: Records[Path][] = [];
    let nextToken: string | undefined;
    do {
      const params = new URLSearchParams({ limit: "25", ...window });
      if (nextToken) params.set("nextToken", nextToken);
      const page = await this.#get<{ records?: Records[Path][]; next_token?: string | null }>(
        `${path}?${params}`
      );
      if (!Array.isArray(page.records)) throw new ToolError(WHOOP_DOWN);
      records.push(...page.records);
      nextToken = page.next_token || undefined;
    } while (nextToken);
    return records;
  }

  async #get<T>(path: string): Promise<T> {
    this.#token ??= this.#store.getAccessToken().then(readToken);
    const token = await this.#token;
    let response = await this.#send(path, token);
    if (response.status === 401) {
      await response.body?.cancel();
      const replacement = readToken(await this.#store.getAccessToken(token));
      this.#token = Promise.resolve(replacement);
      response = await this.#send(path, replacement);
    }
    if (response.ok) {
      try {
        return await response.json<T>();
      } catch {
        throw new ToolError(WHOOP_DOWN);
      }
    }
    await response.body?.cancel();
    if (response.status === 429) throw rateLimited(retryAfterSeconds(response));
    if (response.status === 401 || response.status === 403) throw new ToolError(RECONNECT);
    if (response.status >= 500) throw new ToolError(WHOOP_DOWN);
    throw new ToolError(
      `WHOOP refused the request (HTTP ${response.status}). Retrying won't help; the connector may need an update.`
    );
  }

  async #send(path: string, token: string): Promise<Response> {
    if (++this.#requests > MAX_REQUESTS) {
      throw new ToolError("That range has too many records to read at once. Ask for a shorter one.");
    }
    try {
      return await fetch(WHOOP_API + path, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch {
      throw new ToolError(WHOOP_DOWN);
    }
  }
}

function readToken(result: AccessToken): string {
  if (result.ok) return result.token;
  switch (result.reason) {
    case "rate_limited":
      throw rateLimited(result.retryAfter);
    case "unavailable":
      throw new ToolError(WHOOP_DOWN);
    case "misconfigured":
      throw new ToolError(
        "WHOOP rejected this connector's app. Check WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET in Cloudflare."
      );
    case "reconnect":
      throw new ToolError(RECONNECT);
  }
}
