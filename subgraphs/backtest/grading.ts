import { GraphQLError } from "graphql";
import type { Band } from "../engine/engine";

export interface Candle {
  /** Unix seconds, as returned by Yahoo. */
  timestamp: number;
  close: number;
}

export interface ForecastInput {
  basePrice: number;
  dft: number[];
  bands: Band[];
}

export interface GradeMetrics {
  daysCompared: number;
  mapeDft: number;
  mapeMedian: number;
  directionHit: boolean;
  bandCoverage: number;
}

export type Predictor = (history: number[], days: number) => Promise<{ dft: number[]; bands: Band[] }>;

const DAY_MS = 86_400_000;
export const GRADE_HORIZONS_DAYS = [7, 30];

/** Mean absolute percentage error over the overlapping length, in percent. */
export function mape(predicted: number[], actual: number[]): number {
  const n = Math.min(predicted.length, actual.length);
  if (n === 0) throw new Error("nothing to compare");
  let sum = 0;
  for (let i = 0; i < n; i++) {
    if (!(actual[i]! > 0)) throw new Error("actual prices must be positive");
    sum += Math.abs(predicted[i]! - actual[i]!) / actual[i]!;
  }
  return (sum / n) * 100;
}

/** Fraction of days where the actual price landed inside [p5, p95] (edges count as inside). */
export function bandCoverage(bands: Band[], actual: number[]): number {
  const n = Math.min(bands.length, actual.length);
  if (n === 0) throw new Error("nothing to compare");
  let hits = 0;
  for (let i = 0; i < n; i++) if (actual[i]! >= bands[i]!.p5 && actual[i]! <= bands[i]!.p95) hits++;
  return hits / n;
}

export function gradeForecast(input: ForecastInput & { actual: number[] }): GradeMetrics {
  const n = Math.min(input.actual.length, input.dft.length, input.bands.length);
  if (n === 0) throw new Error("nothing to compare");
  const actual = input.actual.slice(0, n);
  const medians = input.bands.slice(0, n).map((b) => b.p50);

  const predictedMove = Math.sign(medians[n - 1]! - input.basePrice);
  const actualMove = Math.sign(actual[n - 1]! - input.basePrice);

  return {
    daysCompared: n,
    mapeDft: mape(input.dft.slice(0, n), actual),
    mapeMedian: mape(medians, actual),
    directionHit: predictedMove === actualMove,
    bandCoverage: bandCoverage(input.bands.slice(0, n), actual),
  };
}

export interface Fold extends GradeMetrics {
  cutIndex: number;
}

export interface WalkForwardResult {
  folds: Fold[];
  avgMapeDft: number;
  avgMapeMedian: number;
  directionAccuracy: number;
  avgBandCoverage: number;
}

/**
 * Slides a cut point through `prices`. At each cut the predictor only sees the
 * history before it, and is graded against the `horizon` prices that followed.
 */
export async function walkForward(opts: {
  prices: number[];
  horizon: number;
  step: number;
  minHistory: number;
  predict: Predictor;
  maxFolds?: number;
}): Promise<WalkForwardResult> {
  const { prices, horizon, step, minHistory, predict, maxFolds = 50 } = opts;
  if (!Number.isInteger(horizon) || horizon < 1) throw new GraphQLError("horizon must be a positive integer");
  if (!Number.isInteger(step) || step < 1) throw new GraphQLError("step must be a positive integer");
  if (!Number.isInteger(minHistory) || minHistory < 2) throw new GraphQLError("minHistory must be at least 2");

  let cuts: number[] = [];
  for (let i = minHistory; i + horizon <= prices.length; i += step) cuts.push(i);
  if (cuts.length === 0) throw new GraphQLError("not enough prices for even one fold");
  cuts = cuts.slice(-maxFolds);

  const folds: Fold[] = [];
  for (const cut of cuts) {
    const history = prices.slice(0, cut);
    const { dft, bands } = await predict(history, horizon);
    folds.push({
      cutIndex: cut,
      ...gradeForecast({ basePrice: history.at(-1)!, dft, bands, actual: prices.slice(cut, cut + horizon) }),
    });
  }

  const avg = (f: (x: Fold) => number) => folds.reduce((s, x) => s + f(x), 0) / folds.length;
  return {
    folds,
    avgMapeDft: avg((f) => f.mapeDft),
    avgMapeMedian: avg((f) => f.mapeMedian),
    directionAccuracy: avg((f) => (f.directionHit ? 1 : 0)),
    avgBandCoverage: avg((f) => f.bandCoverage),
  };
}

export interface PredictionRecord extends ForecastInput {
  id: string;
  symbol: string;
  /** Epoch milliseconds. */
  createdAt: number;
  days: number;
}

export interface Grade extends GradeMetrics {
  predictionId: string;
  symbol: string;
  horizonDays: number;
  gradedAt: number;
}

/**
 * Grades every (prediction, horizon) pair whose horizon has elapsed and that has
 * not been graded yet. Only candles after the prediction, up to the horizon, count.
 */
export function dueGrades(opts: {
  predictions: PredictionRecord[];
  candles: Map<string, Candle[]>;
  now: number;
  graded: Set<string>;
  horizons?: number[];
}): Grade[] {
  const { predictions, candles, now, graded, horizons = GRADE_HORIZONS_DAYS } = opts;
  const out: Grade[] = [];

  for (const p of predictions) {
    const series = candles.get(p.symbol);
    if (!series) continue;

    for (const h of horizons) {
      if (graded.has(`${p.id}:${h}`) || now < p.createdAt + h * DAY_MS) continue;

      const actual = series
        .filter((c) => c.timestamp * 1000 > p.createdAt && c.timestamp * 1000 <= p.createdAt + h * DAY_MS)
        .sort((a, b) => a.timestamp - b.timestamp)
        .map((c) => c.close);
      if (actual.length === 0) continue;

      out.push({
        predictionId: p.id,
        symbol: p.symbol,
        horizonDays: h,
        gradedAt: now,
        ...gradeForecast({ basePrice: p.basePrice, dft: p.dft, bands: p.bands, actual }),
      });
    }
  }
  return out;
}
