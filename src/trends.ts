import { formatDay, type CycleDays } from "./days";
import { asleepMs, duration, kcal, round, scoreOf, type Unscored } from "./format";
import type { Cycle, Recovery, Sleep } from "./whoop";

type CycleScore = NonNullable<Cycle["score"]>;
type RecoveryScore = NonNullable<Recovery["score"]>;
type SleepScore = NonNullable<Sleep["score"]>;
type Value = number | null | undefined;

type Metric = { unit: string; format?: (value: number) => string; digits?: number } & (
  | { from: "cycle"; read: (score: CycleScore) => Value }
  | { from: "recovery"; read: (score: RecoveryScore) => Value }
  | { from: "sleep"; read: (score: SleepScore) => Value }
);

export const METRICS = {
  recovery_score: { from: "recovery", unit: "%", read: (s) => s.recovery_score },
  hrv: { from: "recovery", unit: "ms", digits: 1, read: (s) => s.hrv_rmssd_milli },
  resting_hr: { from: "recovery", unit: "bpm", read: (s) => s.resting_heart_rate },
  spo2: { from: "recovery", unit: "%", digits: 1, read: (s) => s.spo2_percentage },
  skin_temp: { from: "recovery", unit: "°C", digits: 1, read: (s) => s.skin_temp_celsius },
  sleep_duration: { from: "sleep", unit: "hours and minutes", format: duration, read: asleepMs },
  sleep_performance: { from: "sleep", unit: "%", read: (s) => s.sleep_performance_percentage },
  sleep_efficiency: { from: "sleep", unit: "%", read: (s) => s.sleep_efficiency_percentage },
  sleep_consistency: { from: "sleep", unit: "%", read: (s) => s.sleep_consistency_percentage },
  respiratory_rate: { from: "sleep", unit: "breaths/min", digits: 1, read: (s) => s.respiratory_rate },
  strain: { from: "cycle", unit: "0-21", digits: 1, read: (s) => s.strain },
  energy: { from: "cycle", unit: "kcal", read: (s) => kcal(s.kilojoule) }
} satisfies Record<string, Metric>;

export type MetricName = keyof typeof METRICS;
export const METRIC_NAMES = Object.keys(METRICS) as [MetricName, ...MetricName[]];

export interface TrendRecords {
  recoveries: Map<number, Recovery>;
  sleeps: Map<number, Sleep>;
}

interface Point {
  day: number;
  date: string;
  value: number | Unscored | null;
  /** Today's strain and energy are still adding up, so they don't count towards averages. */
  partial: boolean;
}

export function buildTrend(name: MetricName, loaded: CycleDays, records: TrendRecords) {
  const metric: Metric = METRICS[name];
  const show = (value: number) => metric.format?.(value) ?? round(value, metric.digits);

  const points = loaded.days.map(({ day, date, main: cycle }): Point => {
    return {
      day,
      date,
      value: cycle ? readMetric(metric, cycle, records) : null,
      partial: metric.from === "cycle" && cycle !== undefined && !cycle.end
    };
  });

  const complete = points.flatMap(({ day, date, value, partial }) =>
    typeof value === "number" && !partial ? [{ day, date, value }] : []
  );
  const average = (items: { value: number }[]) =>
    items.length ? show(items.reduce((sum, item) => sum + item.value, 0) / items.length) : null;
  const extreme = (better: (a: number, b: number) => boolean) => {
    const [first, ...rest] = complete;
    if (!first) return null;
    const best = rest.reduce((a, b) => (better(b.value, a.value) ? b : a), first);
    return { value: show(best.value), date: best.date };
  };

  // Weeks count back from the last day, so only the oldest can be short.
  const weekly = [];
  const { first, last } = loaded.range;
  for (let end = last; end >= first; end -= 7) {
    const start = Math.max(first, end - 6);
    const week = complete.filter(({ day }) => day >= start && day <= end);
    weekly.unshift({
      start: formatDay(start),
      end: formatDay(end),
      average: average(week),
      days_counted: week.length
    });
  }

  const partial = points.find((point) => point.partial && typeof point.value === "number");
  return {
    unit: metric.unit,
    average: average(complete),
    low: extreme((a, b) => a < b),
    high: extreme((a, b) => a > b),
    weekly,
    daily: Object.fromEntries(
      points.flatMap(({ date, value }) =>
        value === null ? [] : [[date, typeof value === "number" ? show(value) : value]]
      )
    ),
    missing_days: points.filter(({ value }) => value === null).map(({ date }) => date),
    ...(partial ? { in_progress_not_averaged: partial.date } : {})
  };
}

function readMetric(metric: Metric, cycle: Cycle, records: TrendRecords): Point["value"] {
  const read = <Score extends object>(
    record: { score_state: string; score?: Score } | undefined,
    pick: (score: Score) => Value
  ): Point["value"] => {
    if (!record) return null;
    const score = scoreOf(record);
    return typeof score === "string" ? score : (pick(score) ?? null);
  };
  switch (metric.from) {
    case "cycle":
      return read(cycle, metric.read);
    case "recovery":
      return read(records.recoveries.get(cycle.id), metric.read);
    case "sleep":
      return read(records.sleeps.get(cycle.id), metric.read);
  }
}
