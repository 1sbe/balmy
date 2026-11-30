import { predictDft, predictMonteCarlo } from "./engine";
import type { Store } from "./store";

export const sdl = /* GraphQL */ `
  type Band {
    day: Int!
    p5: Float!
    p50: Float!
    p95: Float!
    mean: Float!
  }

  type Prediction @key(fields: "id") {
    id: ID!
    symbol: String!
    createdAt: Float!
    days: Int!
    topK: Int!
    numPaths: Int!
    meanReversion: Boolean!
    basePrice: Float!
    dft: [Float!]!
    bands: [Band!]!
  }

  type Ticker @key(fields: "symbol") @extends {
    symbol: String! @external
    historyCloses: [Float!]! @external
    """
    Runs the DFT + Ito Monte Carlo engine on the most recent "lookback" daily closes (default: all
    available, about 2 years) and stores the result. "days" may be 1 to 365.
    """
    forecast(
      lookback: Int
      days: Int = 7
      topK: Int = 8
      numPaths: Int = 1000
      meanReversion: Boolean = true
    ): Prediction @requires(fields: "historyCloses")
    predictions(limit: Int = 20): [Prediction!]!
  }

  type Query {
    prediction(id: ID!): Prediction
    predictions(symbol: String, limit: Int = 20): [Prediction!]!
  }
`;

export function createResolvers(store: Store) {
  return {
    Query: {
      prediction: (_: unknown, { id }: { id: string }) => store.get(Number(id)),
      predictions: (_: unknown, a: { symbol?: string; limit: number }) =>
        store.list(a.symbol?.trim().toUpperCase(), a.limit),
    },
    Prediction: {
      __resolveReference: (ref: { id: string }) => store.get(Number(ref.id)),
    },
    Ticker: {
      __resolveReference: (ref: { symbol: string; historyCloses?: number[] }) => ref,
      predictions: (t: { symbol: string }, a: { limit: number }) => store.list(t.symbol, a.limit),
      forecast: async (
        t: { symbol: string; historyCloses: number[] },
        a: { lookback?: number | null; days: number; topK: number; numPaths: number; meanReversion: boolean },
      ) => {
        const prices = a.lookback ? t.historyCloses.slice(-a.lookback) : t.historyCloses;
        const [dft, mc] = await Promise.all([
          predictDft(prices, a.days, a.topK),
          predictMonteCarlo(prices, a.days, a.topK, a.numPaths, a.meanReversion),
        ]);
        return store.save({
          symbol: t.symbol,
          days: a.days,
          topK: a.topK,
          numPaths: a.numPaths,
          meanReversion: a.meanReversion,
          basePrice: prices[prices.length - 1]!,
          inputPrices: prices,
          dft,
          bands: mc.bands,
        });
      },
    },
  };
}
