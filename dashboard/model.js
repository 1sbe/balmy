// Pure helpers for the dashboard, kept DOM-free so they can be unit tested.

const MIN_BAR_PERCENT = 1;

export function mergeSpans(current, incoming, limit) {
  const seen = new Set(current.map((span) => span.spanId));
  return [...current, ...incoming.filter((span) => !seen.has(span.spanId))]
    .sort((left, right) => right.startMs - left.startMs)
    .slice(0, limit);
}

/** Groups raw spans into traces, newest first. */
export function groupTraces(spans) {
  const byId = new Map();
  for (const s of spans) {
    if (!byId.has(s.traceId)) byId.set(s.traceId, []);
    byId.get(s.traceId).push(s);
  }

  const traces = [];
  for (const [traceId, group] of byId) {
    const request = group.find((s) => s.kind === "request") ?? null;
    const subgraphs = group.filter((s) => s.kind === "subgraph").sort((a, b) => a.startMs - b.startMs);

    // Subgraph spans can arrive before the request span closes, so derive a window from them.
    const first = Math.min(...group.map((s) => s.startMs));
    const window = request ?? {
      startMs: first,
      durationMs: Math.max(...group.map((s) => s.startMs + s.durationMs)) - first,
    };

    traces.push({
      traceId,
      request,
      subgraphs,
      operation: request?.operation ?? subgraphs[0]?.operation ?? null,
      startMs: window.startMs,
      totalMs: window.durationMs,
      status: group.some((s) => s.status === "error") ? "error" : "ok",
      errors: [...new Set(group.filter((s) => s.error).map((s) => {
        const detail = s.error.replace("Unexpected error.", "Unexpected internal error. Check server logs for details.");
        return `${s.subgraph ?? "request"}: ${detail}`;
      }))],
    });
  }
  return traces.sort((a, b) => b.startMs - a.startMs);
}

export function pageTraces(spans, page, pageSize = 15) {
  const traces = groupTraces(spans);
  const pages = Math.max(1, Math.ceil(traces.length / pageSize));
  const current = Math.max(0, Math.min(page, pages - 1));
  return { traces: traces.slice(current * pageSize, (current + 1) * pageSize), page: current, pages };
}

/** Bar geometry (percent of the trace window) for each span in a trace. */
export function waterfall(trace) {
  const total = trace.totalMs > 0 ? trace.totalMs : 1;
  const spans = trace.request ? [trace.request, ...trace.subgraphs] : trace.subgraphs;
  return spans.map((s) => {
    const width = Math.max(Math.min((s.durationMs / total) * 100, 100), MIN_BAR_PERCENT);
    const left = Math.min(Math.max(((s.startMs - trace.startMs) / total) * 100, 0), 100 - width);
    return {
      label: s.kind === "request" ? "request" : s.subgraph,
      kind: s.kind,
      subgraph: s.subgraph,
      status: s.status,
      durationMs: s.durationMs,
      left,
      width,
    };
  });
}

/** Aggregate track record across graded predictions; stats are null when there are none. */
export function summarizeGrades(grades) {
  if (!grades.length) {
    return { count: 0, avgMapeDft: null, avgMapeMedian: null, directionAccuracy: null, avgBandCoverage: null };
  }
  const avg = (f) => grades.reduce((s, g) => s + f(g), 0) / grades.length;
  return {
    count: grades.length,
    avgMapeDft: avg((g) => g.mapeDft),
    avgMapeMedian: avg((g) => g.mapeMedian),
    directionAccuracy: avg((g) => (g.directionHit ? 1 : 0)),
    avgBandCoverage: avg((g) => g.bandCoverage),
  };
}

/** Linear scales for the price chart; y grows upward in value, downward on screen. */
export function chartScale({ min, max, count, width, height, pad }) {
  const xSpan = Math.max(count - 1, 1);
  const ySpan = max - min || 1;
  return {
    x: (i) => pad + (i / xSpan) * (width - 2 * pad),
    y: (v) => height - pad - ((v - min) / ySpan) * (height - 2 * pad),
    indexAt: (px) => Math.round(((px - pad) / (width - 2 * pad)) * xSpan),
  };
}

/** Selectable history ranges: Yahoo range code plus the approximate number of trading days it spans. */
export const HISTORY_RANGES = [
  { value: "5d", label: "5 days", tradingDays: 5 },
  { value: "1mo", label: "1 month", tradingDays: 21 },
  { value: "3mo", label: "3 months", tradingDays: 63 },
  { value: "6mo", label: "6 months", tradingDays: 126 },
  { value: "1y", label: "1 year", tradingDays: 252 },
  { value: "2y", label: "2 years", tradingDays: 504 },
];

const DAY_MS = 86400000;

/** The date `n` business days (Mon-Fri) after `ms`; holidays are ignored. */
export function nextBusinessDay(ms, n) {
  let date = ms;
  for (let left = n; left > 0; ) {
    date += DAY_MS;
    const dow = new Date(date).getUTCDay();
    if (dow !== 0 && dow !== 6) left--;
  }
  return date;
}

const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Price range for the y axis. Candle wicks only count when candlesticks are drawn. */
export function priceExtent({ candles, forecast, candlesticks }) {
  const values = [
    ...candles.map((c) => c.close),
    ...(candlesticks ? candles.flatMap((c) => [c.high, c.low]) : []),
    ...(forecast ? [...forecast.bands.flatMap((b) => [b.p5, b.p95]), ...forecast.dft] : []),
  ];
  return { min: Math.min(...values), max: Math.max(...values) };
}

/** What is under the mouse at pixel `x`: a historical candle or a forecast day. */
export function hoverInfo({ x, scale, candles, forecast }) {
  const count = candles.length + (forecast ? forecast.bands.length : 0);
  const index = Math.min(Math.max(scale.indexAt(x), 0), count - 1);

  if (index < candles.length) {
    const c = candles[index];
    return { kind: "history", index, date: isoDate(c.timestamp * 1000), open: c.open, high: c.high, low: c.low, close: c.close };
  }

  const day = index - candles.length + 1;
  const band = forecast.bands[day - 1];
  const lastMs = candles[candles.length - 1].timestamp * 1000;
  return {
    kind: "forecast", index, day, date: isoDate(nextBusinessDay(lastMs, day)),
    p5: band.p5, p50: band.p50, p95: band.p95, dft: forecast.dft[day - 1],
  };
}
