import { afterEach, describe, expect, test } from "bun:test";
import { createResolvers } from "../subgraphs/backtest/schema";
import type { Grade, Predictor } from "../subgraphs/backtest/grading";
import { openStore } from "../subgraphs/backtest/store";

const stores: ReturnType<typeof openStore>[] = [];
afterEach(() => stores.splice(0).forEach((s) => s.close()));

const band = (day: number, last: number) => ({ day, p5: last - 5, p50: last, p95: last + 5, mean: last });
const flat: Predictor = async (history, days) => {
  const last = history.at(-1)!;
  return { dft: Array(days).fill(last), bands: Array.from({ length: days }, (_, d) => band(d + 1, last)) };
};

function setup(grader = { runOnce: async () => ({ grades: [] as Grade[], errors: [] as string[] }) }) {
  const store = openStore(":memory:");
  stores.push(store);
  const seen: [number, number][] = [];
  const r = createResolvers({
    store,
    grader,
    makePredictor: (topK, numPaths) => {
      seen.push([topK, numPaths]);
      return flat;
    },
  });
  return { store, r, seen };
}

const closes = Array.from({ length: 40 }, (_, i) => 100 + i);
const args = { horizon: 5, step: 10, topK: 3, numPaths: 20, minHistory: 10 };

describe("backtest resolvers", () => {
  test("Ticker.backtest runs walk-forward on the supplied closes and persists it", async () => {
    const { r, store, seen } = setup();
    const b = await r.Ticker.backtest({ symbol: "AAA", dailyCloses: closes }, args);
    expect(seen).toEqual([[3, 20]]);
    expect(b.symbol).toBe("AAA");
    expect(b.folds.map((f) => f.cutIndex)).toEqual([10, 20, 30]);
    expect(store.getBacktest(b.id)).toEqual(b);
    expect(r.Query.backtest(null, { id: String(b.id) })).toEqual(b);
    expect(r.Query.backtests(null, { symbol: " aaa ", limit: 5 })).toHaveLength(1);
  });

  test("rejects an impossible backtest without storing it", async () => {
    const { r, store } = setup();
    await expect(r.Ticker.backtest({ symbol: "AAA", dailyCloses: [1, 2, 3] }, args)).rejects.toThrow();
    expect(store.listBacktests(undefined, 10)).toHaveLength(0);
  });

  test("exposes grades through Query, Ticker and Prediction", () => {
    const { r, store } = setup();
    const g = (id: string, symbol: string, horizonDays = 7): Grade => ({
      predictionId: id, symbol, horizonDays, gradedAt: 1, daysCompared: 2,
      mapeDft: 1, mapeMedian: 1, directionHit: true, bandCoverage: 1,
    });
    store.saveGrades([g("1", "AAA"), g("1", "AAA", 30), g("2", "BBB")]);

    expect(r.Query.grades(null, { symbol: "aaa", limit: 10 })).toHaveLength(2);
    expect(r.Ticker.grades({ symbol: "BBB" }, { limit: 10 })).toHaveLength(1);
    expect(r.Prediction.grades({ id: "1" }).map((x) => x.horizonDays)).toEqual([7, 30]);
  });

  test("Mutation.gradeDuePredictions runs the grader and reports what it did", async () => {
    const grade: Grade = {
      predictionId: "1", symbol: "AAA", horizonDays: 7, gradedAt: 1, daysCompared: 1,
      mapeDft: 0, mapeMedian: 0, directionHit: true, bandCoverage: 1,
    };
    const { r } = setup({ runOnce: async () => ({ grades: [grade], errors: ["BAD: nope"] }) });
    expect(await r.Mutation.gradeDuePredictions()).toEqual({ grades: [grade], errors: ["BAD: nope"] });
  });
});
