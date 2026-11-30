import { afterEach, describe, expect, test } from "bun:test";
import { createResolvers } from "../subgraphs/engine/schema";
import { openStore } from "../subgraphs/engine/store";

const stores: ReturnType<typeof openStore>[] = [];
const memStore = () => {
  const s = openStore(":memory:");
  stores.push(s);
  return s;
};
afterEach(() => stores.splice(0).forEach((s) => s.close()));

const sample = (symbol: string) => ({
  symbol, days: 2, topK: 3, numPaths: 10, meanReversion: true, basePrice: 10,
  inputPrices: [9, 10], dft: [10, 11], bands: [{ day: 1, p5: 9, p50: 10, p95: 11, mean: 10 }],
});

describe("prediction store", () => {
  test("round-trips a prediction including JSON columns and booleans", () => {
    const s = memStore();
    const saved = s.save({ ...sample("AAPL"), meanReversion: false, createdAt: 123 });
    expect(s.get(saved.id)).toEqual(saved);
    expect(saved.createdAt).toBe(123);
    expect(s.get(saved.id)!.meanReversion).toBe(false);
  });

  test("returns null for unknown ids", () => {
    expect(memStore().get(999)).toBeNull();
  });

  test("lists newest first, filtered by symbol and limited", () => {
    const s = memStore();
    s.save(sample("AAPL"));
    s.save(sample("MSFT"));
    const last = s.save(sample("AAPL"));
    expect(s.list("AAPL").map((p) => p.id)).toEqual([last.id, 1]);
    expect(s.list(undefined, 2)).toHaveLength(2);
  });
});

describe("engine resolvers", () => {
  const closes = Array.from({ length: 60 }, (_, i) => 100 + 5 * Math.sin(i / 3));
  const args = { days: 4, topK: 5, numPaths: 100, meanReversion: true };

  test("forecast computes from supplied closes and persists the result", async () => {
    const store = memStore();
    const r = createResolvers(store);
    const p = await r.Ticker.forecast({ symbol: "AAPL", historyCloses: closes }, args);

    expect(p.basePrice).toBe(closes.at(-1)!);
    expect(p.dft).toHaveLength(4);
    expect(p.bands).toHaveLength(4);
    expect(r.Query.prediction(null, { id: String(p.id) })).toEqual(p);
    expect(r.Ticker.predictions({ symbol: "AAPL" }, { limit: 5 })).toHaveLength(1);
  });

  test("forecast rejects bad input without storing anything", async () => {
    const store = memStore();
    const r = createResolvers(store);
    await expect(r.Ticker.forecast({ symbol: "X", historyCloses: [1] }, args)).rejects.toThrow();
    expect(store.list()).toHaveLength(0);
  });

  test("lookback limits the forecast to the most recent closes", async () => {
    const r = createResolvers(memStore());
    const p = await r.Ticker.forecast({ symbol: "AAPL", historyCloses: closes }, { ...args, lookback: 10 });
    expect(p.inputPrices).toEqual(closes.slice(-10));
    expect(p.basePrice).toBe(closes.at(-1)!);
  });

  test("a lookback longer than the history uses all of it", async () => {
    const r = createResolvers(memStore());
    const p = await r.Ticker.forecast({ symbol: "AAPL", historyCloses: closes }, { ...args, lookback: 5000 });
    expect(p.inputPrices).toHaveLength(60);
  });

  test("forecasts up to 365 days and rejects more", async () => {
    const r = createResolvers(memStore());
    const p = await r.Ticker.forecast({ symbol: "AAPL", historyCloses: closes }, { ...args, days: 365, numPaths: 20 });
    expect(p.bands).toHaveLength(365);
    await expect(
      r.Ticker.forecast({ symbol: "AAPL", historyCloses: closes }, { ...args, days: 366 }),
    ).rejects.toThrow(/365/);
  });

  test("predictions query normalizes the symbol", async () => {
    const store = memStore();
    const r = createResolvers(store);
    await r.Ticker.forecast({ symbol: "AAPL", historyCloses: closes }, args);
    expect(r.Query.predictions(null, { symbol: " aapl ", limit: 10 })).toHaveLength(1);
  });
});
