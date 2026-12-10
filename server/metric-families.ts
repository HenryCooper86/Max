// Metric families with labels, and histograms, for GET /metrics (server/prometheus.ts). Kept apart
// from the exporter so a module can build its families without loading the relay's configuration.

export type MetricType = "counter" | "gauge" | "histogram";

/** A family with labels, for what a flat source cannot say: a histogram, or one count per platform. */
export type MetricFamily = {
  /** The full name, `max_` prefixed. */
  name: string;
  type: MetricType;
  help: string;
  samples: Array<{ suffix?: "_bucket" | "_sum" | "_count"; labels?: Record<string, string>; value: number }>;
};

/** A sample value as the exposition format writes it. */
export function formatValue(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}

/**
 * One histogram series: `counts[i]` observations at or below `bounds[i]` (not yet cumulative),
 * then those above the last bound. Gives the `_bucket` lines with `le`, then `_sum` and `_count`.
 */
export function histogramSamples(
  bounds: readonly number[],
  counts: readonly number[],
  sum: number,
  labels: Record<string, string> = {}
): MetricFamily["samples"] {
  const samples: MetricFamily["samples"] = [];
  let cumulative = 0;
  for (const [index, bound] of bounds.entries()) {
    cumulative += counts[index] ?? 0;
    samples.push({ suffix: "_bucket", labels: { ...labels, le: formatValue(bound) }, value: cumulative });
  }
  cumulative += counts[bounds.length] ?? 0;
  samples.push({ suffix: "_bucket", labels: { ...labels, le: "+Inf" }, value: cumulative });
  samples.push({ suffix: "_sum", labels, value: sum }, { suffix: "_count", labels, value: cumulative });
  return samples;
}
