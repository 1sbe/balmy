import { Database } from "bun:sqlite";
import { GraphQLError } from "graphql";
import { serveSubgraph } from "../../lib/subgraph";

const PORT = Number(process.env.MARKET_PORT ?? 4001);
const TTL_MS = 5 * 60 * 1000;

const db = new Database(process.env.MARKET_DB ?? "market.sqlite", { create: true });
db.run(`CREATE TABLE IF NOT EXISTS chart_cache (
  ticker TEXT NOT NULL, range TEXT NOT NULL, interval TEXT NOT NULL,
  fetched_at INTEGER NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (ticker, range, interval)
)`);

interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

async function fetchCandles(ticker: string, range: string, interval: string): Promise<Candle[]> {
  const row = db
    .query<{ fetched_at: number; payload: string }, [string, string, string]>(
      "SELECT fetched_at, payload FROM chart_cache WHERE ticker=? AND range=? AND interval=?",
    )
    .get(ticker, range, interval);
  if (row && Date.now() - row.fetched_at < TTL_MS) return JSON.parse(row.payload);

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?range=${encodeURIComponent(range)}&interval=${encodeURIComponent(interval)}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (balmy)" } });
  } catch {
    throw new GraphQLError(`Could not reach Yahoo Finance for ${ticker}; check network connectivity and retry.`);
  }
  if (!res.ok) throw new GraphQLError(`Yahoo Finance returned HTTP ${res.status} for ${ticker} (${range}, ${interval}).`);
  let json: any;
  try {
    json = await res.json();
  } catch {
    throw new GraphQLError(`Yahoo Finance returned an invalid response for ${ticker}.`);
  }
  const result = json?.chart?.result?.[0];
  if (!result) throw new GraphQLError(`Yahoo Finance has no data for ${ticker}: ${json?.chart?.error?.description ?? "empty result"}`);

  const q = result.indicators.quote[0];
  const candles: Candle[] = [];
  (result.timestamp ?? []).forEach((t: number, i: number) => {
    // Yahoo returns nulls for non-trading intervals
    if (q.close[i] == null) return;
    candles.push({
      timestamp: t,
      open: q.open[i],
      high: q.high[i],
      low: q.low[i],
      close: q.close[i],
      volume: q.volume[i] ?? 0,
    });
  });

  db.run("INSERT OR REPLACE INTO chart_cache VALUES (?,?,?,?,?)", [
    ticker, range, interval, Date.now(), JSON.stringify(candles),
  ]);
  return candles;
}

const sdl = /* GraphQL */ `
  type Candle {
    timestamp: Int!
    open: Float!
    high: Float!
    low: Float!
    close: Float!
    volume: Float!
  }

  type Ticker @key(fields: "symbol") {
    symbol: String!
    candles(range: String = "1y", interval: String = "1d"): [Candle!]!
    closes(range: String = "1y", interval: String = "1d"): [Float!]!
    "Last year of daily closes. Argument-free so other subgraphs can @requires it."
    dailyCloses: [Float!]!
    "Last two years of daily closes, for the engine's lookback ranges."
    historyCloses: [Float!]!
  }

  type Query {
    ticker(symbol: String!): Ticker!
  }
`;

const normalize = (s: string) => s.trim().toUpperCase();

const resolvers = {
  Query: { ticker: (_: unknown, { symbol }: { symbol: string }) => ({ symbol: normalize(symbol) }) },
  Ticker: {
    __resolveReference: (ref: { symbol: string }) => ({ symbol: normalize(ref.symbol) }),
    candles: (t: { symbol: string }, a: { range: string; interval: string }) =>
      fetchCandles(t.symbol, a.range, a.interval),
    closes: async (t: { symbol: string }, a: { range: string; interval: string }) =>
      (await fetchCandles(t.symbol, a.range, a.interval)).map((c) => c.close),
    dailyCloses: async (t: { symbol: string }) =>
      (await fetchCandles(t.symbol, "1y", "1d")).map((c) => c.close),
    historyCloses: async (t: { symbol: string }) =>
      (await fetchCandles(t.symbol, "2y", "1d")).map((c) => c.close),
  },
};

serveSubgraph({ name: "market", port: PORT, sdl, entities: ["Ticker"], resolvers });
