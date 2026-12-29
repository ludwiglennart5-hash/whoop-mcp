/**
 * Runs every tool on made-up data while the Worker starts. JavaScript is compiled the first time it
 * runs, which used to happen during the first request. Startup has its own, much larger CPU limit.
 * Cloudflare allows no network, timers or random values at startup, so nothing here may use them.
 */

import { createMcpHandler, InMemoryTransport, type JSONRPCMessage } from "@modelcontextprotocol/server";
import type { Env } from "./config";
import { createServer } from "./tools";
import { METRIC_NAMES } from "./trends";
import type { WhoopClient, Window } from "./whoop";

const HOUR_MS = 3_600_000;

const REQUESTS: [method: string, params: object][] = [
  [
    "initialize",
    { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "warm-up", version: "1" } }
  ],
  ["tools/list", {}],
  ["tools/call", { name: "get_daily_summary", arguments: {} }],
  ["tools/call", { name: "get_recovery", arguments: {} }],
  ["tools/call", { name: "get_sleep", arguments: { include_naps: true } }],
  ["tools/call", { name: "get_activity", arguments: {} }],
  ["tools/call", { name: "get_trends", arguments: { days: 7, metrics: METRIC_NAMES } }]
];

const SCORES: Record<string, object> = {
  "/cycle": { strain: 9.5, kilojoule: 8000.5, average_heart_rate: 70, max_heart_rate: 150 },
  "/recovery": {
    user_calibrating: false,
    recovery_score: 60,
    resting_heart_rate: 50,
    hrv_rmssd_milli: 60.5,
    spo2_percentage: 96.5,
    skin_temp_celsius: 33.5
  },
  "/activity/sleep": {
    stage_summary: {
      total_in_bed_time_milli: 3e7,
      total_awake_time_milli: 1e6,
      total_light_sleep_time_milli: 1e7,
      total_slow_wave_sleep_time_milli: 5e6,
      total_rem_sleep_time_milli: 6e6,
      disturbance_count: 5
    },
    sleep_needed: {
      baseline_milli: 3e7,
      need_from_sleep_debt_milli: 1,
      need_from_recent_strain_milli: 1,
      need_from_recent_nap_milli: 0
    },
    respiratory_rate: 15.5,
    sleep_performance_percentage: 90,
    sleep_consistency_percentage: 80,
    sleep_efficiency_percentage: 90
  },
  "/activity/workout": {
    strain: 8.5,
    average_heart_rate: 140,
    max_heart_rate: 170,
    kilojoule: 2000,
    zone_durations: {
      zone_zero_milli: 0,
      zone_one_milli: 1e5,
      zone_two_milli: 1e5,
      zone_three_milli: 1e5,
      zone_four_milli: 1e5,
      zone_five_milli: 0
    }
  }
};

/** Stands in for WHOOP, with one record a day from the start of the requested range. */
const madeUpClient = {
  async list(path: string, window: Window) {
    const first = Date.parse(window.start);
    return Array.from({ length: 10 }, (_, day) => {
      const start = first + day * 24 * HOUR_MS;
      return {
        id: day,
        cycle_id: day,
        start: new Date(start).toISOString(),
        end: new Date(start + (path === "/cycle" ? 24 : 8) * HOUR_MS).toISOString(),
        timezone_offset: "-08:00",
        nap: false,
        sport_name: "running",
        score_state: "SCORED",
        score: SCORES[path]
      };
    });
  }
} as unknown as WhoopClient;

/** Has no settings, tokens or access to storage. */
const makeServer = () => createServer({} as Env, () => madeUpClient);

/** Returns the replies so a test can check that they all worked. */
export async function warmUp(): Promise<JSONRPCMessage[]> {
  const replies = await runTools();
  await runHttp();
  return replies;
}

async function runTools(): Promise<JSONRPCMessage[]> {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await makeServer().connect(transport);
  await client.start();
  const replies: JSONRPCMessage[] = [];
  for (const [id, [method, params]] of REQUESTS.entries()) {
    const reply = new Promise<JSONRPCMessage>((resolve) => (client.onmessage = resolve));
    await client.send({ jsonrpc: "2.0", id, method, params: { ...params } });
    replies.push(await reply);
  }
  return replies;
}

/** Stops partway, where the SDK asks for a random ID. By then most of its HTTP code has run. */
async function runHttp(): Promise<void> {
  const request = new Request("https://warm-up.invalid/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }
  });
  const parsedBody = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  await createMcpHandler(makeServer)
    .fetch(request, { parsedBody })
    .catch(() => {});
}
