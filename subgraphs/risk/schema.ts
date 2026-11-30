import { assess, stubConnectors, type Connector } from "./connectors";
import type { Store } from "./store";

export const sdl = /* GraphQL */ `
  "A risk finding attached to a prediction. Currently produced by stub connectors."
  type Flag {
    id: ID!
    predictionId: ID!
    symbol: String!
    source: String!
    severity: String!
    reason: String!
    createdAt: Float!
  }

  type Prediction @key(fields: "id") @extends {
    id: ID! @external
    symbol: String! @external
    "Risk flags from SEC, CVE, weather and news connectors. Assessed on first read, then stored."
    flags: [Flag!]! @requires(fields: "symbol")
  }

  type Query {
    flags(symbol: String, limit: Int = 50): [Flag!]!
  }
`;

export interface ResolverDeps {
  store: Store;
  connectors?: Connector[];
}

export function createResolvers({ store, connectors = stubConnectors }: ResolverDeps) {
  return {
    Query: {
      flags: (_: unknown, a: { symbol?: string; limit: number }) =>
        store.list(a.symbol?.trim().toUpperCase() || undefined, a.limit),
    },
    Prediction: {
      __resolveReference: (ref: { id: string; symbol?: string }) => ref,
      flags: async (p: { id: string | number; symbol: string }) => {
        const id = String(p.id);
        if (!store.isAssessed(id)) {
          const { findings, errors } = await assess(p.symbol, connectors);
          store.saveFlags(findings.map((f) => ({ ...f, predictionId: id, symbol: p.symbol })));
          // Only a clean run is final; otherwise the failed connectors are retried on the next read.
          if (!errors.length) store.markAssessed(id);
          else console.warn(`[risk] prediction ${id}: ${errors.join(" | ")}`);
        }
        return store.flagsFor(id);
      },
    },
  };
}
