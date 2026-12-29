/** Turns WHOOP records into the values Claude sees. */

import { localTime } from "./days";
import type { Cycle, Recovery, Sleep, Workout } from "./whoop";

/** Why a record has no score. Never reported as a number. */
export type Unscored = "pending" | "unscorable";

export function scoreOf<Score>(record: { score_state: string; score?: Score }): Score | Unscored {
  if (record.score_state === "SCORED" && record.score) return record.score;
  return record.score_state === "UNSCORABLE" ? "unscorable" : "pending";
}

export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function round(value: number, digits = 0): number {
  return Number(value.toFixed(digits));
}

/** Null when WHOOP left the value out, as it does for sensors a strap doesn't have. */
function optional(value: number | null | undefined, digits = 0): number | null {
  return typeof value === "number" ? round(value, digits) : null;
}

export function kcal(kilojoule: number): number {
  return round(kilojoule / 4.184);
}

export function asleepMs(score: NonNullable<Sleep["score"]>): number {
  const stages = score.stage_summary;
  return (
    stages.total_light_sleep_time_milli +
    stages.total_slow_wave_sleep_time_milli +
    stages.total_rem_sleep_time_milli
  );
}

export function formatRecovery(record: Recovery) {
  const score = scoreOf(record);
  if (typeof score === "string") return score;
  return {
    recovery_score_pct: round(score.recovery_score),
    hrv_ms: round(score.hrv_rmssd_milli, 1),
    resting_hr_bpm: round(score.resting_heart_rate),
    spo2_pct: optional(score.spo2_percentage, 1),
    skin_temp_c: optional(score.skin_temp_celsius, 1),
    ...(score.user_calibrating ? { calibrating: true } : {})
  };
}

export function formatSleep(record: Sleep) {
  const times = {
    start: localTime(record.start, record.timezone_offset),
    end: localTime(record.end, record.timezone_offset)
  };
  const score = scoreOf(record);
  if (typeof score === "string") return { ...times, score };
  const { stage_summary: stages, sleep_needed: need } = score;
  return {
    ...times,
    asleep: duration(asleepMs(score)),
    in_bed: duration(stages.total_in_bed_time_milli),
    stages: {
      light: duration(stages.total_light_sleep_time_milli),
      deep: duration(stages.total_slow_wave_sleep_time_milli),
      rem: duration(stages.total_rem_sleep_time_milli),
      awake: duration(stages.total_awake_time_milli)
    },
    disturbances: stages.disturbance_count,
    sleep_needed: duration(
      need.baseline_milli +
        need.need_from_sleep_debt_milli +
        need.need_from_recent_strain_milli +
        need.need_from_recent_nap_milli // Zero or negative: naps reduce the need.
    ),
    performance_pct: optional(score.sleep_performance_percentage),
    efficiency_pct: optional(score.sleep_efficiency_percentage),
    consistency_pct: optional(score.sleep_consistency_percentage),
    respiratory_rate: optional(score.respiratory_rate, 1)
  };
}

export function formatStrain(cycle: Cycle) {
  const score = scoreOf(cycle);
  if (typeof score === "string") return score;
  return {
    strain: round(score.strain, 1),
    energy_kcal: kcal(score.kilojoule),
    avg_hr_bpm: score.average_heart_rate,
    max_hr_bpm: score.max_heart_rate
  };
}

export function formatWorkout(record: Workout) {
  const about = {
    sport: record.sport_name,
    start: localTime(record.start, record.timezone_offset),
    duration: duration(Date.parse(record.end) - Date.parse(record.start))
  };
  const score = scoreOf(record);
  if (typeof score === "string") return { ...about, score };
  const zones = score.zone_durations;
  return {
    ...about,
    strain: round(score.strain, 1),
    energy_kcal: kcal(score.kilojoule),
    avg_hr_bpm: score.average_heart_rate,
    max_hr_bpm: score.max_heart_rate,
    hr_zones: {
      zone_0: duration(zones.zone_zero_milli),
      zone_1: duration(zones.zone_one_milli),
      zone_2: duration(zones.zone_two_milli),
      zone_3: duration(zones.zone_three_milli),
      zone_4: duration(zones.zone_four_milli),
      zone_5: duration(zones.zone_five_milli)
    }
  };
}
