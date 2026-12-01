import { dueGrades, GRADE_HORIZONS_DAYS, type Candle, type Grade, type PredictionRecord } from "./grading";
import type { Store } from "./store";

const DAY_MS = 86_400_000;

export interface GraderDeps {
  store: Store;
  fetchPredictions: () => Promise<PredictionRecord[]>;
  fetchCandles: (symbol: string) => Promise<Candle[]>;
  now?: () => number;
}

export interface GraderResult {
  grades: Grade[];
  errors: string[];
}

export function createGrader(deps: GraderDeps) {
  const { store, fetchPredictions, fetchCandles, now = Date.now } = deps;

  return {
    /** Grades everything that has come due since the last run. Failures are reported, not thrown. */
    async runOnce(): Promise<GraderResult> {
      const errors: string[] = [];
      let predictions: PredictionRecord[];
      try {
        predictions = await fetchPredictions();
      } catch (err) {
        return { grades: [], errors: [`predictions: ${(err as Error).message}`] };
      }

      const graded = store.gradedKeys();
      const t = now();
      const symbols = new Set(
        predictions
          .filter((p) => GRADE_HORIZONS_DAYS.some((h) => !graded.has(`${p.id}:${h}`) && t >= p.createdAt + h * DAY_MS))
          .map((p) => p.symbol),
      );

      const candles = new Map<string, Candle[]>();
      await Promise.all(
        [...symbols].map(async (symbol) => {
          try {
            candles.set(symbol, await fetchCandles(symbol));
          } catch (err) {
            errors.push(`${symbol}: ${(err as Error).message}`);
          }
        }),
      );

      const grades = dueGrades({ predictions, candles, now: t, graded });
      store.saveGrades(grades);
      return { grades, errors };
    },
  };
}

/** Wraps a job so overlapping ticks are skipped and errors never escape the timer. */
export function createTick(run: () => Promise<unknown>) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await run();
    } catch (err) {
      console.error("[backtest] grading run failed:", (err as Error).message);
    } finally {
      running = false;
    }
  };
}

/** Reads predictions and prices back through the gateway, the same way any client would. */
export function createGatewayClient(url: string) {
  async function gql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join("; "));
    if (!json.data) throw new Error(`gateway returned HTTP ${res.status} with no data`);
    return json.data;
  }

  return {
    async fetchPredictions(): Promise<PredictionRecord[]> {
      const data = await gql<{ predictions: PredictionRecord[] }>(
        `query GraderPredictions { predictions(limit: 500) { id symbol createdAt days basePrice dft bands { day p5 p50 p95 mean } } }`,
      );
      return data.predictions;
    },
    async fetchCandles(symbol: string): Promise<Candle[]> {
      const data = await gql<{ ticker: { candles: Candle[] } }>(
        `query GraderCandles($symbol: String!) { ticker(symbol: $symbol) { candles(range: "6mo") { timestamp close } } }`,
        { symbol },
      );
      return data.ticker.candles;
    },
  };
}
