import { histogramSamples, type MetricFamily } from "../metric-families";

/**
 * How WebRTC sessions sound, as the clients hear them.
 *
 * Every 10 seconds in which the assistant's voice reached it, a client on WebRTC sends
 * `{ "type": "transport.quality", ... }` on the events channel with what its WebRTC stack measured of
 * that voice: packets lost, audio it had to make up that could be heard, and jitter. Like the other `transport.`
 * messages, no session sees it. The relay only adds it up here, by platform, for GET /metrics.
 * Nothing in it identifies the user, and nothing of it is logged.
 */

const QUALITY_REPORT_INTERVAL_MS = 10_000;
/** Reports from one peer closer together than this are dropped, so a client cannot inflate the counts. */
const MIN_REPORT_GAP_MS = QUALITY_REPORT_INTERVAL_MS / 2;

const PLATFORMS = ["web", "ios", "android"] as const;
type Platform = (typeof PLATFORMS)[number] | "other";

type Measure = {
  /** The field of the report. */
  field: "lossPercent" | "concealedPercent" | "jitterMs";
  name: string;
  help: string;
  bounds: readonly number[];
  /** Values above this are not believed. */
  max: number;
};

const PERCENT_BOUNDS = [0, 0.5, 1, 2, 5, 10, 20] as const;

const MEASURES: readonly Measure[] = [
  {
    field: "lossPercent",
    name: "max_webrtc_client_loss_percent",
    help: "Packets of the assistant's voice lost on the way to the client, per 10 s report, in percent.",
    bounds: PERCENT_BOUNDS,
    max: 100
  },
  {
    field: "concealedPercent",
    name: "max_webrtc_client_concealed_percent",
    help: "Audio the client had to make up for lost or late packets, and that could be heard, per 10 s report, in percent.",
    bounds: PERCENT_BOUNDS,
    max: 100
  },
  {
    field: "jitterMs",
    name: "max_webrtc_client_jitter_ms",
    help: "Jitter of the assistant's voice at the client, in milliseconds.",
    bounds: [5, 10, 20, 30, 50, 100, 200],
    max: 60_000
  }
];

type Series = { counts: number[]; sum: number };

export class WebRtcQuality {
  private readonly reports = new Map<Platform, number>();
  private readonly series = new Map<string, Series>();

  /**
   * Adds one report: the text of a `transport.quality` message. `lastAt` is when this peer's last
   * report was taken, so a report too soon after it is ignored. Returns when this one was taken,
   * or `undefined` when it was not.
   */
  record(text: string, at: number, lastAt: number | undefined): number | undefined {
    if (lastAt !== undefined && at - lastAt < MIN_REPORT_GAP_MS) return undefined;
    let report: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
      report = parsed as Record<string, unknown>;
    } catch {
      return undefined;
    }
    const platform: Platform = PLATFORMS.find((known) => known === report.platform) ?? "other";
    const values = MEASURES.flatMap((measure) => {
      const value = report[measure.field];
      return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= measure.max
        ? [{ measure, value }]
        : [];
    });
    if (values.length === 0) return undefined;
    this.reports.set(platform, (this.reports.get(platform) ?? 0) + 1);
    for (const { measure, value } of values) {
      const key = `${measure.name} ${platform}`;
      let series = this.series.get(key);
      if (!series) {
        series = { counts: new Array<number>(measure.bounds.length + 1).fill(0), sum: 0 };
        this.series.set(key, series);
      }
      const bucket = measure.bounds.findIndex((bound) => value <= bound);
      series.counts[bucket === -1 ? measure.bounds.length : bucket]! += 1;
      series.sum += value;
    }
    return at;
  }

  /** The /metrics families: reports by platform, then a histogram per measure by platform. */
  families(): MetricFamily[] {
    const platforms: Platform[] = [...PLATFORMS, "other"];
    return [
      {
        name: "max_webrtc_client_quality_reports_total",
        type: "counter",
        help: "Quality reports from clients on WebRTC, one per 10 s in which the assistant's voice reached them.",
        samples: platforms.map((platform) => ({ labels: { platform }, value: this.reports.get(platform) ?? 0 }))
      },
      ...MEASURES.map((measure): MetricFamily => ({
        name: measure.name,
        type: "histogram",
        help: measure.help,
        samples: platforms.flatMap((platform) => {
          const series = this.series.get(`${measure.name} ${platform}`);
          return histogramSamples(measure.bounds, series?.counts ?? [], series?.sum ?? 0, { platform });
        })
      }))
    ];
  }
}
