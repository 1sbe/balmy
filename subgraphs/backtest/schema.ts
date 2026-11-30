import { predictDft, predictMonteCarlo } from "../engine/engine";
import type { GraderResult } from "./grader";
import { walkForward, type Predictor } from "./grading";
import type { Store } from "./store";

export const sdl = /* GraphQL */ `
  type Grade {
    predictionId: ID!
    symbol: String!
    "Calendar days after the prediction was made at which it was graded (7 or 30)."
    horizonDays: Int!
    gradedAt: Float!
    "How many forecast days had real prices to compare against."
    daysCompared: Int!
    "Mean absolute percentage error of the DFT line, in percent."
    mapeDft: Float!
    "Mean absolute percentage error of the Monte Carlo median, in percent."
    mapeMedian: Float!
    "Did the median call the direction of the final compared day correctly."
    directionHit: Boolean!
    "Fraction of days the real price landed inside the 5th-95th percentile band."
    bandCoverage: Float!
  }

  type GradeRun {
    grades: [Grade!]!
    errors: [String!]!
  }

  type BacktestFold {
    cutIndex: Int!
    daysCompared: Int!
    mapeDft: Float!
    mapeMedian: Float!
    directionHit: Boolean!
    bandCoverage: Float!
  }

  type Backtest {
    id: ID!
    symbol: String!
    createdAt: Float!
    horizon: Int!
    step: Int!
    topK: Int!
    numPaths: Int!
    folds: [BacktestFold!]!
    avgMapeDft: Float!
    avgMapeMedian: Float!
    directionAccuracy: Float!
    avgBandCoverage: Float!
  }

  type Prediction @key(fields: "id") @extends {
    id: ID! @external
    grades: [Grade!]!
  }

  type Ticker @key(fields: "symbol") @extends {
    symbol: String! @external
    dailyCloses: [Float!]! @external
    "Walk-forward backtest of the engine on the last year of closes. Stores the result."
    backtest(
      horizon: Int = 7
      step: Int = 10
      topK: Int = 8
      numPaths: Int = 200
      minHistory: Int = 120
    ): Backtest @requires(fields: "dailyCloses")
    grades(limit: Int = 20): [Grade!]!
  }

  type Query {
    grades(symbol: String, limit: Int = 20): [Grade!]!
    backtest(id: ID!): Backtest
    backtests(symbol: String, limit: Int = 20): [Backtest!]!
  }

  type Mutation {
    "Grades every stored prediction whose 7 or 30 day horizon has elapsed. Also runs on a schedule."
    gradeDuePredictions: GradeRun!
  }
`;

/** The real predictor: the same WASM math the engine subgraph serves, used as a library. */
export const createEnginePredictor =
  (topK: number, numPaths: number): Predictor =>
  async (history, days) => {
    const [dft, mc] = await Promise.all([
      predictDft(history, days, topK),
      predictMonteCarlo(history, days, topK, numPaths),
    ]);
    return { dft, bands: mc.bands };
  };

export interface ResolverDeps {
  store: Store;
  grader: { runOnce(): Promise<GraderResult> };
  makePredictor?: (topK: number, numPaths: number) => Predictor;
}

const normalize = (s?: string | null) => s?.trim().toUpperCase() || undefined;

export function createResolvers({ store, grader, makePredictor = createEnginePredictor }: ResolverDeps) {
  return {
    Query: {
      grades: (_: unknown, a: { symbol?: string; limit: number }) => store.listGrades(normalize(a.symbol), a.limit),
      backtest: (_: unknown, { id }: { id: string }) => store.getBacktest(Number(id)),
      backtests: (_: unknown, a: { symbol?: string; limit: number }) => store.listBacktests(normalize(a.symbol), a.limit),
    },
    Mutation: {
      gradeDuePredictions: () => grader.runOnce(),
    },
    Prediction: {
      __resolveReference: (ref: { id: string }) => ref,
      grades: (p: { id: string }) => store.gradesFor(String(p.id)),
    },
    Ticker: {
      __resolveReference: (ref: { symbol: string }) => ref,
      grades: (t: { symbol: string }, a: { limit: number }) => store.listGrades(t.symbol, a.limit),
      backtest: async (
        t: { symbol: string; dailyCloses: number[] },
        a: { horizon: number; step: number; topK: number; numPaths: number; minHistory: number },
      ) => {
        const result = await walkForward({
          prices: t.dailyCloses,
          horizon: a.horizon,
          step: a.step,
          minHistory: a.minHistory,
          predict: makePredictor(a.topK, a.numPaths),
        });
        return store.saveBacktest({
          symbol: t.symbol, horizon: a.horizon, step: a.step, topK: a.topK, numPaths: a.numPaths, ...result,
        });
      },
    },
  };
}
