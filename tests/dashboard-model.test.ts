import { describe, expect, test } from "bun:test";
import * as model from "../dashboard/model.js";

// model.js is plain browser JS; treat it loosely so tests can poke at its shapes.
const { chartScale, groupTraces, mergeSpans, pageTraces, summarizeGrades, waterfall } = model as any;

const sp = (over: Record<string, unknown>) => ({
  traceId: "t1", spanId: Math.random().toString(), kind: "subgraph", subgraph: "market",
  operation: "Q", query: "{ a }", startMs: 0, durationMs: 10, status: "ok", error: null, ...over,
});

describe("mergeSpans", () => {
  test("keeps the newest unique spans after reconnecting", () => {
    const old = sp({ spanId: "old", startMs: 1 });
    const recent = sp({ spanId: "recent", startMs: 2 });
    const missed = sp({ spanId: "missed", startMs: 3 });
    expect(mergeSpans([recent, old], [missed, recent], 2).map((span: any) => span.spanId)).toEqual(["missed", "recent"]);
  });
});

describe("groupTraces", () => {
  test("groups spans by trace and separates the request from subgraph calls", () => {
    const traces = groupTraces([
      sp({ traceId: "a", kind: "request", subgraph: null, startMs: 0, durationMs: 100, operation: "Forecast" }),
      sp({ traceId: "a", subgraph: "engine", startMs: 60, durationMs: 30 }),
      sp({ traceId: "a", subgraph: "market", startMs: 5, durationMs: 40 }),
    ]);
    expect(traces).toHaveLength(1);
    expect(traces[0].operation).toBe("Forecast");
    expect(traces[0].totalMs).toBe(100);
    expect(traces[0].subgraphs.map((s: any) => s.subgraph)).toEqual(["market", "engine"]);
  });

  test("orders traces newest first", () => {
    const traces = groupTraces([
      sp({ traceId: "old", kind: "request", startMs: 100 }),
      sp({ traceId: "new", kind: "request", startMs: 900 }),
    ]);
    expect(traces.map((t: any) => t.traceId)).toEqual(["new", "old"]);
  });

  test("a trace is failed if any span failed", () => {
    const [t] = groupTraces([
      sp({ kind: "request", subgraph: null }),
      sp({ status: "error", error: "boom" }),
    ]);
    expect(t.status).toBe("error");
    expect(t.errors).toEqual(["market: boom"]);
  });

  test("identifies the failing service and directs masked errors to logs", () => {
    const [trace] = groupTraces([sp({ status: "error", error: "Unexpected error. (field: ticker.candles)" })]);
    expect(trace.errors[0]).toBe("market: Unexpected internal error. Check server logs for details. (field: ticker.candles)");
  });

  test("falls back to the widest subgraph window when the request span has not arrived", () => {
    const [t] = groupTraces([sp({ startMs: 10, durationMs: 20 }), sp({ startMs: 25, durationMs: 30 })]);
    expect(t.request).toBeNull();
    expect(t.startMs).toBe(10);
    expect(t.totalMs).toBe(45);
  });

  test("returns nothing for no spans", () => {
    expect(groupTraces([])).toEqual([]);
  });
});

describe("pageTraces", () => {
  test("paginates complete traces newest first and clamps the page", () => {
    const spans = Array.from({ length: 32 }, (_, index) => [
      sp({ traceId: `trace-${index}`, kind: "request", startMs: index }),
      sp({ traceId: `trace-${index}`, kind: "subgraph", startMs: index }),
    ]).flat();
    const first = pageTraces(spans, 0);
    const last = pageTraces(spans, 99);
    expect(first.traces).toHaveLength(15);
    expect(first.traces[0].traceId).toBe("trace-31");
    expect(first.traces[0].subgraphs).toHaveLength(1);
    expect(last).toMatchObject({ page: 2, pages: 3 });
    expect(last.traces.map((trace: any) => trace.traceId)).toEqual(["trace-1", "trace-0"]);
    expect(pageTraces([], -1)).toEqual({ traces: [], page: 0, pages: 1 });
  });
});

describe("waterfall", () => {
  test("positions bars as percentages of the trace window", () => {
    const [t] = groupTraces([
      sp({ kind: "request", subgraph: null, startMs: 1000, durationMs: 200 }),
      sp({ subgraph: "market", startMs: 1000, durationMs: 100 }),
      sp({ subgraph: "engine", startMs: 1100, durationMs: 50 }),
    ]);
    const rows = waterfall(t);
    expect(rows.map((r: any) => [r.label, r.left, r.width])).toEqual([
      ["request", 0, 100],
      ["market", 0, 50],
      ["engine", 50, 25],
    ]);
  });

  test("clamps to the window and never renders a zero-width bar", () => {
    const [t] = groupTraces([
      sp({ kind: "request", subgraph: null, startMs: 0, durationMs: 100 }),
      sp({ subgraph: "market", startMs: 99.9, durationMs: 50 }),
      sp({ subgraph: "engine", startMs: 10, durationMs: 0 }),
    ]);
    const [, market, engine] = waterfall(t);
    expect(market.left + market.width).toBeLessThanOrEqual(100);
    expect(engine.width).toBeGreaterThan(0);
  });

  test("handles a zero-length trace", () => {
    const [t] = groupTraces([sp({ kind: "request", subgraph: null, startMs: 5, durationMs: 0 })]);
    expect(waterfall(t)[0].width).toBeGreaterThan(0);
  });
});

describe("chartScale", () => {
  test("maps values into the drawing area with y inverted", () => {
    const s = chartScale({ min: 100, max: 200, count: 5, width: 400, height: 200, pad: 0 });
    expect(s.x(0)).toBe(0);
    expect(s.x(4)).toBe(400);
    expect(s.y(100)).toBe(200);
    expect(s.y(200)).toBe(0);
  });

  test("copes with a flat series", () => {
    const s = chartScale({ min: 50, max: 50, count: 3, width: 100, height: 100, pad: 10 });
    expect(Number.isFinite(s.y(50))).toBe(true);
  });

  test("copes with a single point", () => {
    const s = chartScale({ min: 1, max: 2, count: 1, width: 100, height: 100, pad: 0 });
    expect(Number.isFinite(s.x(0))).toBe(true);
  });
});

describe("summarizeGrades", () => {
  const g = (over: Record<string, unknown>) => ({
    mapeDft: 10, mapeMedian: 4, directionHit: true, bandCoverage: 0.5, ...over,
  });

  test("averages error and coverage and reports the direction hit rate", () => {
    const s = summarizeGrades([g({}), g({ mapeMedian: 8, directionHit: false, bandCoverage: 1 })]);
    expect(s).toEqual({ count: 2, avgMapeDft: 10, avgMapeMedian: 6, directionAccuracy: 0.5, avgBandCoverage: 0.75 });
  });

  test("returns null stats when there is nothing to summarize", () => {
    expect(summarizeGrades([])).toEqual({
      count: 0, avgMapeDft: null, avgMapeMedian: null, directionAccuracy: null, avgBandCoverage: null,
    });
  });
});

describe("history ranges", () => {
  const { HISTORY_RANGES, nextBusinessDay } = model as any;

  test("offers day, month and year ranges with trading-day lookbacks, up to 2 years", () => {
    const values = HISTORY_RANGES.map((r: any) => r.value);
    expect(values).toEqual(["5d", "1mo", "3mo", "6mo", "1y", "2y"]);
    const days = HISTORY_RANGES.map((r: any) => r.tradingDays);
    expect([...days].sort((a, b) => a - b)).toEqual(days);
    expect(days.at(-1)).toBeLessThanOrEqual(1000);
  });

  test("nextBusinessDay skips weekends", () => {
    const fri = Date.UTC(2026, 10, 27);
    expect(new Date(nextBusinessDay(fri, 1)).toISOString().slice(0, 10)).toBe("2026-11-30");
    expect(new Date(nextBusinessDay(fri, 6)).toISOString().slice(0, 10)).toBe("2026-12-07");
    expect(new Date(nextBusinessDay(Date.UTC(2026, 10, 25), 1)).toISOString().slice(0, 10)).toBe("2026-11-26");
  });
});

describe("hoverInfo", () => {
  const { hoverInfo, priceExtent } = model as any;
  const day = 86400;
  const candles = [0, 1, 2].map((i) => ({
    timestamp: Date.UTC(2026, 10, 23 + i) / 1000, open: 10 + i, high: 12 + i, low: 9 + i, close: 11 + i,
  }));
  const forecast = { bands: [{ day: 1, p5: 1, p50: 2, p95: 3 }, { day: 2, p5: 4, p50: 5, p95: 6 }], dft: [7, 8] };
  const scale = chartScale({ min: 0, max: 1, count: 5, width: 104, height: 10, pad: 2 }); // x = 2 + 25*i

  test("maps a pixel to the nearest history candle with its date, open and close", () => {
    const h = hoverInfo({ x: 27.4, scale, candles, forecast });
    expect(h).toMatchObject({ kind: "history", index: 1, open: 11, close: 12, high: 13, low: 10 });
    expect(h.date).toBe("2026-11-24");
  });

  test("maps pixels past the last candle to forecast days with projected dates", () => {
    const h = hoverInfo({ x: 95, scale, candles, forecast });
    expect(h).toMatchObject({ kind: "forecast", index: 4, day: 2, p5: 4, p50: 5, p95: 6, dft: 8 });
    expect(h.date).toBe("2026-11-27"); // Mon 23rd + 2 candles = Wed 25th; +2 business days = Fri 27th
  });

  test("clamps pixels outside the plot to the ends", () => {
    expect(hoverInfo({ x: -50, scale, candles, forecast }).index).toBe(0);
    expect(hoverInfo({ x: 9999, scale, candles, forecast }).index).toBe(4);
  });

  test("works with no forecast", () => {
    const only = chartScale({ min: 0, max: 1, count: 3, width: 104, height: 10, pad: 2 });
    expect(hoverInfo({ x: 9999, scale: only, candles, forecast: null }).kind).toBe("history");
  });

  test("priceExtent covers wicks when candlesticks are shown, otherwise only closes", () => {
    expect(priceExtent({ candles, forecast, candlesticks: false })).toEqual({ min: 1, max: 13 });
    expect(priceExtent({ candles, forecast, candlesticks: true })).toEqual({ min: 1, max: 14 });
  });
});
