import { afterEach, describe, expect, test } from "bun:test";
import { createGatewayClient, createGrader, createTick } from "../subgraphs/backtest/grader";
import type { Candle, Grade, PredictionRecord } from "../subgraphs/backtest/grading";
import { openStore } from "../subgraphs/backtest/store";

const DAY = 86_400_000;
const created = Date.UTC(2026, 0, 5);
const band = (day: number) => ({ day, p5: 90, p50: 100 + day, p95: 115, mean: 100 + day });
const prediction = (id: string, symbol: string): PredictionRecord => ({
  id, symbol, createdAt: created, days: 2, basePrice: 100, dft: [101, 102], bands: [band(1), band(2)],
});
const candles = (): Candle[] => [1, 2].map((d) => ({ timestamp: (created + d * DAY) / 1000, close: 100 + d }));

const stores: ReturnType<typeof openStore>[] = [];
const memStore = () => {
  const s = openStore(":memory:");
  stores.push(s);
  return s;
};
afterEach(() => stores.splice(0).forEach((s) => s.close()));

const grade = (over: Partial<Grade> = {}): Grade => ({
  predictionId: "1", symbol: "AAA", horizonDays: 7, gradedAt: 5, daysCompared: 2,
  mapeDft: 1, mapeMedian: 2, directionHit: true, bandCoverage: 0.5, ...over,
});

describe("backtest store", () => {
  test("round-trips grades and reports which (prediction, horizon) pairs are done", () => {
    const s = memStore();
    s.saveGrades([grade(), grade({ horizonDays: 30, directionHit: false })]);
    expect(s.gradedKeys()).toEqual(new Set(["1:7", "1:30"]));
    expect(s.gradesFor("1")).toEqual([grade(), grade({ horizonDays: 30, directionHit: false })]);
  });

  test("never stores the same (prediction, horizon) twice", () => {
    const s = memStore();
    s.saveGrades([grade()]);
    s.saveGrades([grade({ mapeDft: 99 })]);
    expect(s.gradesFor("1")).toHaveLength(1);
    expect(s.gradesFor("1")[0]!.mapeDft).toBe(1);
  });

  test("lists grades newest first, filtered by symbol", () => {
    const s = memStore();
    s.saveGrades([grade({ predictionId: "1", gradedAt: 1 }), grade({ predictionId: "2", symbol: "BBB", gradedAt: 2 })]);
    expect(s.listGrades(undefined, 10).map((g) => g.predictionId)).toEqual(["2", "1"]);
    expect(s.listGrades("AAA", 10).map((g) => g.predictionId)).toEqual(["1"]);
  });

  test("stores backtest results with their folds", () => {
    const s = memStore();
    const saved = s.saveBacktest({
      symbol: "AAA", horizon: 7, step: 5, topK: 8, numPaths: 100,
      folds: [{ cutIndex: 10, daysCompared: 7, mapeDft: 1, mapeMedian: 2, directionHit: true, bandCoverage: 1 }],
      avgMapeDft: 1, avgMapeMedian: 2, directionAccuracy: 1, avgBandCoverage: 1,
    });
    expect(s.getBacktest(saved.id)).toEqual(saved);
    expect(s.listBacktests("AAA", 5)).toHaveLength(1);
    expect(s.getBacktest(999)).toBeNull();
  });
});

describe("grader", () => {
  test("grades due predictions once and persists them", async () => {
    const store = memStore();
    const fetchCandles = async () => candles();
    const grader = createGrader({
      store, fetchPredictions: async () => [prediction("1", "AAA")], fetchCandles, now: () => created + 8 * DAY,
    });
    const first = await grader.runOnce();
    expect(first.grades).toHaveLength(1);
    expect(store.gradesFor("1")).toHaveLength(1);

    const second = await grader.runOnce();
    expect(second.grades).toEqual([]);
  });

  test("does not fetch market data for symbols with nothing due", async () => {
    const asked: string[] = [];
    const grader = createGrader({
      store: memStore(),
      fetchPredictions: async () => [prediction("1", "AAA")],
      fetchCandles: async (s) => (asked.push(s), candles()),
      now: () => created + 1 * DAY,
    });
    await grader.runOnce();
    expect(asked).toEqual([]);
  });

  test("fetches each symbol once, and one failing symbol does not block the rest", async () => {
    const store = memStore();
    const asked: string[] = [];
    const grader = createGrader({
      store,
      fetchPredictions: async () => [prediction("1", "AAA"), prediction("2", "AAA"), prediction("3", "BAD")],
      fetchCandles: async (s) => {
        asked.push(s);
        if (s === "BAD") throw new Error("Yahoo Finance returned 404");
        return candles();
      },
      now: () => created + 8 * DAY,
    });
    const r = await grader.runOnce();
    expect(asked.sort()).toEqual(["AAA", "BAD"]);
    expect(r.grades.map((g) => g.predictionId).sort()).toEqual(["1", "2"]);
    expect(r.errors).toEqual(["BAD: Yahoo Finance returned 404"]);
  });

  test("a failure fetching predictions is reported, not thrown", async () => {
    const grader = createGrader({
      store: memStore(), fetchPredictions: async () => { throw new Error("gateway down"); },
      fetchCandles: async () => [], now: () => 0,
    });
    const r = await grader.runOnce();
    expect(r.grades).toEqual([]);
    expect(r.errors[0]).toContain("gateway down");
  });
});

describe("tick", () => {
  test("skips a tick while the previous run is still going", async () => {
    let release!: () => void;
    let runs = 0;
    const tick = createTick(() => {
      runs++;
      return new Promise<void>((r) => (release = r));
    });
    const a = tick();
    await tick();
    expect(runs).toBe(1);
    release();
    await a;
    tick();
    expect(runs).toBe(2);
  });

  test("keeps going after a run throws", async () => {
    let runs = 0;
    const tick = createTick(async () => {
      runs++;
      throw new Error("boom");
    });
    await tick();
    await tick();
    expect(runs).toBe(2);
  });
});

describe("gateway client", () => {
  const server = Bun.serve({
    port: 45872,
    async fetch(req) {
      const { query, variables } = (await req.json()) as any;
      if (query.includes("predictions")) {
        return Response.json({
          data: {
            predictions: [{ id: "7", symbol: "AAA", createdAt: 5, days: 1, basePrice: 10, dft: [11], bands: [band(1)] }],
          },
        });
      }
      if (variables.symbol === "BAD") return Response.json({ errors: [{ message: "nope" }] });
      return Response.json({ data: { ticker: { candles: [{ timestamp: 1, close: 2 }] } } });
    },
  });
  afterEach(() => {});
  const client = createGatewayClient("http://localhost:45872/graphql");

  test("fetches predictions", async () => {
    expect((await client.fetchPredictions())[0]).toMatchObject({ id: "7", symbol: "AAA", days: 1 });
  });
  test("fetches candles", async () => {
    expect(await client.fetchCandles("AAA")).toEqual([{ timestamp: 1, close: 2 }]);
  });
  test("surfaces GraphQL errors", async () => {
    await expect(client.fetchCandles("BAD")).rejects.toThrow("nope");
    server.stop(true);
  });
});
