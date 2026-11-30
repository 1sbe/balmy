import { describe, expect, test } from "bun:test";
import {
  bandCoverage, dueGrades, gradeForecast, mape, walkForward, type Candle, type Predictor,
} from "../subgraphs/backtest/grading";

const band = (day: number, p5: number, p50: number, p95: number) => ({ day, p5, p50, p95, mean: p50 });
const DAY = 86_400_000;

describe("mape", () => {
  test("is the mean absolute percentage error", () => {
    expect(mape([110, 90], [100, 100])).toBeCloseTo(10);
  });
  test("is zero for a perfect forecast", () => {
    expect(mape([5, 6], [5, 6])).toBe(0);
  });
  test("only compares the overlapping length", () => {
    expect(mape([100, 999], [100])).toBe(0);
  });
  test("rejects empty input and non-positive actuals", () => {
    expect(() => mape([], [])).toThrow();
    expect(() => mape([1], [0])).toThrow();
  });
});

describe("bandCoverage", () => {
  test("is the fraction of days the actual price fell inside [p5, p95]", () => {
    const bands = [band(1, 9, 10, 11), band(2, 9, 10, 11), band(3, 9, 10, 11), band(4, 9, 10, 11)];
    expect(bandCoverage(bands, [10, 8, 11, 12])).toBe(0.5);
  });
  test("treats the band edges as inside", () => {
    expect(bandCoverage([band(1, 9, 10, 11)], [9])).toBe(1);
  });
});

describe("gradeForecast", () => {
  const bands = [band(1, 95, 101, 107), band(2, 96, 103, 110)];

  test("scores error, direction and coverage together", () => {
    const g = gradeForecast({ basePrice: 100, dft: [102, 104], bands, actual: [101, 105] });
    expect(g.daysCompared).toBe(2);
    expect(g.mapeDft).toBeCloseTo(((1 / 101 + 1 / 105) / 2) * 100);
    expect(g.mapeMedian).toBeCloseTo(((0 + 2 / 105) / 2) * 100);
    expect(g.directionHit).toBe(true);
    expect(g.bandCoverage).toBe(1);
  });

  test("misses direction when the median and the market move opposite ways", () => {
    const g = gradeForecast({ basePrice: 100, dft: [102, 104], bands, actual: [99, 97] });
    expect(g.directionHit).toBe(false);
  });

  test("grades only the days that have actually happened", () => {
    const g = gradeForecast({ basePrice: 100, dft: [102, 104], bands, actual: [101] });
    expect(g.daysCompared).toBe(1);
  });

  test("throws when there is nothing to compare", () => {
    expect(() => gradeForecast({ basePrice: 100, dft: [1], bands: [band(1, 1, 1, 1)], actual: [] })).toThrow();
  });
});

describe("walkForward", () => {
  const prices = Array.from({ length: 30 }, (_, i) => 100 + i);
  // always predicts the last seen price, flat
  const flat: Predictor = async (history, days) => {
    const last = history.at(-1)!;
    return { dft: Array(days).fill(last), bands: Array.from({ length: days }, (_, d) => band(d + 1, last - 5, last, last + 5)) };
  };

  test("slides the cut point by `step` and never peeks past the cut", async () => {
    const seen: number[] = [];
    const spy: Predictor = async (history, days) => {
      seen.push(history.length);
      return flat(history, days);
    };
    const r = await walkForward({ prices, horizon: 5, step: 5, minHistory: 10, predict: spy });
    expect(seen).toEqual([10, 15, 20, 25]);
    expect(r.folds.map((f) => f.cutIndex)).toEqual([10, 15, 20, 25]);
  });

  test("scores each fold against the prices that followed the cut", async () => {
    const r = await walkForward({ prices, horizon: 2, step: 10, minHistory: 10, predict: flat });
    // cut 10: history ends 109, actual 110, 111 -> mape(dft)
    expect(r.folds[0]!.mapeDft).toBeCloseTo(((1 / 110 + 2 / 111) / 2) * 100);
  });

  test("aggregates folds", async () => {
    const r = await walkForward({ prices, horizon: 3, step: 7, minHistory: 10, predict: flat });
    const avg = r.folds.reduce((s, f) => s + f.mapeDft, 0) / r.folds.length;
    expect(r.avgMapeDft).toBeCloseTo(avg);
    // flat predictor on a steadily rising series never calls the direction
    expect(r.directionAccuracy).toBe(0);
    expect(r.avgBandCoverage).toBeGreaterThan(0);
  });

  test("rejects configurations that yield no folds or bad parameters", async () => {
    await expect(walkForward({ prices, horizon: 5, step: 1, minHistory: 29, predict: flat })).rejects.toThrow(/fold/);
    await expect(walkForward({ prices, horizon: 0, step: 1, minHistory: 10, predict: flat })).rejects.toThrow();
    await expect(walkForward({ prices, horizon: 5, step: 0, minHistory: 10, predict: flat })).rejects.toThrow();
    await expect(walkForward({ prices, horizon: 5, step: 1, minHistory: 1, predict: flat })).rejects.toThrow();
  });

  test("caps the number of folds to keep the O(N^2) DFT affordable", async () => {
    const long = Array.from({ length: 600 }, (_, i) => 100 + (i % 7));
    const r = await walkForward({ prices: long, horizon: 1, step: 1, minHistory: 10, predict: flat, maxFolds: 12 });
    expect(r.folds).toHaveLength(12);
    // keeps the most recent folds
    expect(r.folds.at(-1)!.cutIndex).toBe(599);
  });
});

describe("dueGrades", () => {
  const created = Date.UTC(2026, 0, 5); // Monday
  const prediction = {
    id: "1", symbol: "AAA", createdAt: created, days: 5, basePrice: 100,
    dft: [101, 102, 103, 104, 105],
    bands: [1, 2, 3, 4, 5].map((d) => band(d, 90, 100 + d, 115)),
  };
  const candle = (dayOffset: number, close: number): Candle => ({
    timestamp: Math.floor((created + dayOffset * DAY) / 1000), close,
  });
  const candles = new Map([["AAA", [candle(-1, 99), candle(1, 101), candle(2, 102), candle(3, 103), candle(8, 110)]]]);

  test("grades a horizon once it has elapsed, using only candles after creation within the horizon", () => {
    const grades = dueGrades({ predictions: [prediction], candles, now: created + 8 * DAY, graded: new Set() });
    expect(grades).toHaveLength(1);
    expect(grades[0]).toMatchObject({ predictionId: "1", symbol: "AAA", horizonDays: 7, daysCompared: 3 });
    expect(grades[0]!.mapeDft).toBeCloseTo(0, 5); // dft 101,102,103 vs 101,102,103
  });

  test("waits until the horizon has elapsed", () => {
    expect(dueGrades({ predictions: [prediction], candles, now: created + 6 * DAY, graded: new Set() })).toEqual([]);
  });

  test("grades both horizons when both are due, and skips ones already graded", () => {
    const all = dueGrades({ predictions: [prediction], candles, now: created + 31 * DAY, graded: new Set() });
    expect(all.map((g) => g.horizonDays)).toEqual([7, 30]);
    const rest = dueGrades({ predictions: [prediction], candles, now: created + 31 * DAY, graded: new Set(["1:7"]) });
    expect(rest.map((g) => g.horizonDays)).toEqual([30]);
  });

  test("skips predictions with no candles yet and symbols without market data", () => {
    const noData = { ...prediction, id: "2", symbol: "ZZZ" };
    expect(dueGrades({ predictions: [noData], candles, now: created + 40 * DAY, graded: new Set() })).toEqual([]);
    const early = new Map([["AAA", [candle(-1, 99)]]]);
    expect(dueGrades({ predictions: [prediction], candles: early, now: created + 40 * DAY, graded: new Set() })).toEqual([]);
  });

  test("never compares more days than the prediction forecast", () => {
    const many = new Map([["AAA", [1, 2, 3, 4, 5, 6].map((d) => candle(d, 100 + d))]]);
    const [g] = dueGrades({ predictions: [{ ...prediction, days: 2, dft: [101, 102], bands: prediction.bands.slice(0, 2) }], candles: many, now: created + 8 * DAY, graded: new Set() });
    expect(g!.daysCompared).toBe(2);
  });
});
