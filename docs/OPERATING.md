# balmy operator guide

How to install, run, query, test and troubleshoot balmy. For what the project is, see the [README](../README.md).

## Status

| Portion | Subgraph | Port | State |
|---|---|---|---|
| 1. Market data (Yahoo Finance) | `market` | 4001 | working |
| 2. Math engine (C++ → WASM) | `engine` | 4002 | working |
| 3. Backtest and grading | `backtest` | 4003 | working |
| 4. Risk flags | `risk` | 4004 | stubbed (connectors are placeholders) |
| Gateway (Hive Gateway, embedded) | n/a | 4000 | working |
| Web dashboard and trace stream | n/a | 4000 (same process) | working |

## Prerequisites

- [Bun](https://bun.sh) 1.3 or later
- [Emscripten](https://emscripten.org) (`emcc` on `PATH`), needed only to compile the engine's WASM
- Outbound HTTPS to `query1.finance.yahoo.com`

```bash
bun install
```

## Running

```bash
bun run dev
```

This does the following, in order:

1. Compiles the WASM if `subgraphs/engine/wasm/engine.wasm` is missing.
2. Starts each subgraph, with its own SQLite file in the current directory.
3. Runs `mesh-compose` to write `gateway/supergraph.graphql` from the live subgraphs.
4. Starts `gateway/main.ts`, which runs the Hive Gateway, the dashboard and the trace stream in one process on <http://localhost:4000>.

Press Ctrl+C to stop everything. The script stops the child processes, so there should be no stray processes afterwards.

Subgraphs must be up before composition, so if you add a subgraph, restart `bun run dev`. The supergraph is not recomposed while the stack is running.

## Dashboard

Open <http://localhost:4000/>.

- **Prediction panel:** pick a ticker and a **History** range (5 days to 2 years), then either:
  - **Fetch history** to just load that range of daily prices onto the chart, or
  - **Predict** to run the engine. The engine learns from exactly the range selected, and `Days` can be 1 to 365. The chart shows the history, the DFT forecast (dashed green), the Monte Carlo median (purple) and the 5th to 95th percentile band.
- **Hovering the chart** shows the date, with open, close, high and low for a historical day. Over the forecast it shows the projected date (weekends skipped, market holidays not), the median, the 90% band and the DFT value.
- **Candlesticks** checkbox switches the history from a closing-price line to candlesticks (green up, red down).
- Short histories give crude forecasts: a 5-day range feeds the engine only 5 prices.
- **Supergraph activity panel:** shows each request as a waterfall. The top bar is the whole client request and the bars below it are the calls the gateway made to each subgraph (`market` in blue, `engine` in purple, failures in red). It loads retained spans and updates live; use **Newer** and **Older** to page through requests. Older pages remain stable until you return to the newest page. The pill shows `live` while the event stream is connected and `reconnecting` while it is not.

Other endpoints on the same port:

| Path | What it returns |
|---|---|
| `/graphql` | The supergraph, with GraphiQL on GET |
| `/events` | Server-sent events: one JSON span per message |
| `/api/traces?limit=N` | The most recent N spans (default 100, max 5000), newest first |
| `/api/traces/<traceId>` | All spans of one request, in start order |

A span has `traceId`, `spanId`, `kind` (`request` or `subgraph`), `subgraph`, `operation`, `query`, `startMs`, `durationMs`, `status` and `error`. Spans are kept in `traces.sqlite`, which is trimmed to the newest 5000.

The trace is recorded by a gateway plugin (`gateway/trace.ts`). Subgraph calls are tied to their request through a trace id placed in the GraphQL context.

## Backtesting and grading

There are two separate mechanisms, and both are stored in `backtest.sqlite`.

### Walk-forward backtest

Asks "how good would this engine have been on this ticker's past?". It slides a cut point through the last year of closes. At each cut the engine only sees the history before it, forecasts the next `horizon` days, and is scored against what actually happened.

```graphql
query BacktestExample {
  ticker(symbol: "AAPL") {
    backtest(horizon: 7, step: 10, topK: 8, numPaths: 200, minHistory: 120) {
      id avgMapeMedian avgMapeDft directionAccuracy avgBandCoverage
      folds { cutIndex mapeMedian directionHit bandCoverage }
    }
  }
}
```

| Argument | Meaning | Default |
|---|---|---|
| `horizon` | Days forecast at each cut | 7 |
| `step` | Days between cuts | 10 |
| `minHistory` | Smallest history the engine is given | 120 |

The dashboard's **Backtest ticker** button runs this with the form's ticker and Top-K. Paths are capped at 300 there to keep it quick.

At most the 50 most recent folds are run, because the DFT is O(N²). A request that leaves no room for even one fold returns an error and stores nothing. Backtests run inside the backtest subgraph using the same WASM math as the engine, so they don't go through the engine subgraph. Each backtest is saved and can be fetched later with `backtest(id:)` or `backtests(symbol:)`.

### Grading stored predictions

Checks real predictions against what actually happened. Each prediction made by `forecast` is graded **7 and 30 calendar days later**, once those days have passed. Only the trading days after the prediction and within the horizon are compared, and never more days than the prediction forecast. `daysCompared` says how many.

| Metric | Meaning |
|---|---|
| `mapeDft`, `mapeMedian` | Mean absolute percentage error of the DFT line and of the Monte Carlo median, in percent. Lower is better. |
| `directionHit` | Whether the median called the direction of the last compared day correctly, relative to the price when the prediction was made |
| `bandCoverage` | Fraction of days the real price landed inside the 5th to 95th percentile band. A good model should be near 0.9. |

Grading runs:

- **On a schedule.** The backtest subgraph asks the gateway for stored predictions, fetches the prices it needs, and grades whatever has come due. It first runs 15 seconds after start, then every `GRADE_INTERVAL_MS` (default one hour). It reads through the gateway, so the gateway must be up, and a failed run is just retried on the next tick.
- **On demand.** `mutation GradeDue { gradeDuePredictions { grades { predictionId horizonDays } errors } }`, or the dashboard's **Grade due predictions** button.

A prediction and horizon pair is graded once and never overwritten. A symbol that fails to fetch (for example, one Yahoo no longer serves) is reported in `errors` and doesn't block the others. Prices come from the last six months, so predictions older than that can't be graded.

Grades appear under predictions (`predictions { grades { ... } }`), under tickers (`ticker(symbol:) { grades }`), as `grades(symbol:, limit:)`, and in the dashboard's **Track record** panel.

A brand new install shows no grades for a week. To see grading work sooner, run a backtest, which needs no waiting.

### How to read the results

A useful forecast beats guessing: direction accuracy clearly above 50%, and band coverage near 90%. In early testing, AAPL scored direction accuracy of about 30 to 40% and band coverage of about 20 to 30%, so the engine as written is not yet predictive. That is the finding the backtester exists to produce.

## Using it

Open <http://localhost:4000/graphql> for GraphiQL, or use curl.
All GraphQL operations sent to the gateway must have a name, such as `query GetPrices` or `mutation GradeDue`. Older stored traces without names are labeled as legacy operations.

Get prices (portion 1):

```bash
curl -s localhost:4000/graphql -H 'content-type: application/json' \
  -d '{"query":"query GetPrices { ticker(symbol:\"AAPL\") { closes(range:\"1mo\") } }"}'
```

Run a prediction (portion 2). The gateway fetches up to two years of daily closes from `market` and passes them to `engine`. `lookback` (optional) uses only the most recent N trading days, and `days` may be 1 to 365:

```graphql
query ForecastExample {
  ticker(symbol: "MSFT") {
    forecast(lookback: 126, days: 7, topK: 8, numPaths: 1000, meanReversion: true) {
      id
      basePrice
      dft
      bands { day p5 p50 p95 mean }
      flags { source severity reason }
    }
  }
}
```

Fetch OHLC candles for any Yahoo range (`5d`, `1mo`, `3mo`, `6mo`, `1y`, `2y`, ...):

```graphql
query GetCandles { ticker(symbol: "MSFT") { candles(range: "3mo") { timestamp open high low close } } }
```

## Risk flags

Portion 4 is **stubbed**. `Prediction.flags` asks four connectors (`sec-edgar`, `cve`, `weather`, `news`) about the prediction's ticker and returns findings with a `severity` of `low`, `medium` or `high`. The current connectors are placeholders: they return fixed, made-up findings, deterministic per ticker, each labelled `[stub]`. They are not real signals and should not be acted on.

The dashboard does not display flags while the connectors are stubs; each prediction still queries them, so `risk` appears in the activity waterfall. Query `flags` through GraphiQL to see them.

- Flags are assessed the first time a prediction's flags are read, then stored in `risk.sqlite`, so they don't change afterwards.
- If one connector fails, the others' flags are still returned, and the failed one is retried on the next read.
- `flags(symbol:, limit:)` lists stored flags.
- To add a real source, implement the `Connector` interface in `subgraphs/risk/connectors.ts` (`source` plus `check(symbol)`) and pass it in `subgraphs/risk/index.ts`. Nothing else needs to change.

List stored predictions:

```graphql
query GetPredictions { predictions(symbol: "MSFT", limit: 5) { id createdAt days basePrice } }
```

Notes:

- `forecast` writes a row every time it runs. It is a query field because it needs `@requires` to receive market data, and federation mutations can't do that.
- `dft` is the deterministic frequency-based extrapolation. `bands` are the p5, p50 and p95 prices per day across the Monte Carlo paths.
- Symbols are upper-cased. An unknown symbol returns a GraphQL error from Yahoo.

## Engine limits

| Parameter | Limit | Why |
|---|---|---|
| Input prices | 2 to 1000 | The C++ DFT is O(N²) |
| `days` | 1 to 365 | Longer horizons are mostly noise |
| `topK` | positive integer | Clamped to the series length |
| `numPaths` | 1 to 10000 | Bounds memory and time |

Violations return a GraphQL error and store nothing.

## Configuration

All settings are environment variables, and all are optional.

| Variable | Default | Meaning |
|---|---|---|
| `GATEWAY_PORT` | 4000 | Gateway port |
| `MARKET_PORT` / `ENGINE_PORT` / `BACKTEST_PORT` / `RISK_PORT` | 4001 / 4002 / 4003 / 4004 | Subgraph ports |
| `MARKET_DB` / `ENGINE_DB` / `BACKTEST_DB` / `RISK_DB` / `TRACE_DB` | `market.sqlite` / `engine.sqlite` / `backtest.sqlite` / `risk.sqlite` / `traces.sqlite` | SQLite file paths |
| `MARKET_URL` / `ENGINE_URL` / `BACKTEST_URL` / `RISK_URL` | `http://localhost:<port>/graphql` | Subgraph URLs used at composition time |
| `GATEWAY_URL` | `http://localhost:4000/graphql` | Where the grader reads predictions and prices from |
| `GRADE_INTERVAL_MS` | 3600000 | How often scheduled grading runs |

If you change a port, set the matching `*_URL` so composition finds it.

## Data

- `market.sqlite` caches Yahoo responses for 5 minutes per ticker, range and interval. Deleting it is safe.
- `engine.sqlite` holds every prediction with its input prices, so it can be graded later. Don't delete it if you want history.
- `backtest.sqlite` holds grades and backtest results. Deleting it just means predictions get graded again on the next run.
- `risk.sqlite` holds risk flags. Deleting it re-runs the (stub) assessment on the next read.
- `traces.sqlite` holds the gateway's activity log and can be deleted whenever you like.
- All five files are git-ignored.

## Tests

```bash
bun run test        # builds the WASM first if it is missing
bun run typecheck
```

The tests don't use the network. They cover the WASM wrapper (known-answer DFT cases, band ordering, validation, memory reuse), the prediction store, the engine resolvers, the federation helper, the trace store and plugin, the dashboard server (static files, trace API, SSE), the dashboard's pure logic (trace grouping, waterfall geometry, chart scaling and hover lookup, history ranges, grade summaries), the grading math (MAPE, direction, band coverage, no-lookahead walk-forward, due-horizon rules), the backtest store and grader (idempotency, partial failures, overlapping ticks), the gateway client and the backtest resolvers, and the risk connectors, store and resolvers.

Don't run bare `bun test` on a fresh clone, because it skips the WASM build and the engine tests will fail.

## Rebuilding the WASM

```bash
bun run build:wasm
```

Run this after editing `subgraphs/engine/wasm/engine.cpp`. The outputs (`engine.js` and `engine.wasm`) are git-ignored.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `ECONNREFUSED` during compose | A subgraph isn't up yet or its port is wrong. Check `*_URL` and the port env vars. |
| `emcc: command not found` | Install Emscripten, then run `bun run build:wasm`. |
| `Cannot find module './wasm/engine.js'` | The WASM hasn't been built. Run `bun run build:wasm`. |
| `Yahoo Finance returned HTTP 429` or `401` | Yahoo may be rate limiting or rejecting requests. Wait and retry; cached tickers may still work. |
| `Port already in use` | A previous run is still alive. Find it with `ss -ltnp \| grep 400` and stop it. |
| Gateway has the old schema | Restart `bun run dev` so the supergraph is recomposed. |
| Dashboard pill stuck on `reconnecting` | The gateway process died. Check the `bun run dev` output. |
| Activity panel empty after a prediction | The request didn't go through `/graphql` on port 4000. Calling a subgraph directly bypasses the gateway and isn't traced. |
| Activity panel shows unnamed legacy operations | Those traces were recorded before operation names were required. New gateway operations must be named. |
| Grading reports `predictions: fetch failed` | The gateway isn't up or `GATEWAY_URL` is wrong. It retries next tick. |
| `Not enough prices for even one fold` | The ticker has too little history for the `minHistory` and `horizon` chosen. Lower `minHistory`. |

## Known engine quirks

These come from the C++ as written, and are not bugs in the wrapper:

- Only the top-K bins by magnitude are used, and the conjugate-symmetric bins aren't mirrored, so trend amplitude may be under-represented.
- With `topK` equal to the series length, the forecast just repeats the start of the series.
- The random generator isn't re-seeded per call (`main` doesn't run under the module), so Monte Carlo results vary with call history within a process.
- Forecasts are a mathematical exercise and not financial advice.
- The DFT forecast extends the series periodically, so a series that ends far from where it started (any trending stock) tends to jump back toward its starting level. Expect steep drops on strongly uptrending tickers. This is how the algorithm behaves, and the backtesting portion exists to measure it.
