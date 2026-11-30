import { afterEach, describe, expect, test } from "bun:test";
import { assess, stubConnectors, type Connector } from "../subgraphs/risk/connectors";
import { createResolvers } from "../subgraphs/risk/schema";
import { openStore } from "../subgraphs/risk/store";

const stores: ReturnType<typeof openStore>[] = [];
const memStore = () => {
  const s = openStore(":memory:");
  stores.push(s);
  return s;
};
afterEach(() => stores.splice(0).forEach((s) => s.close()));

const finding = (source: string, reason = "r") => ({ source, severity: "medium" as const, reason });
const fixed = (source: string, reason?: string): Connector => ({ source, check: async () => [finding(source, reason)] });
const broken = (source: string): Connector => ({
  source,
  check: async () => {
    throw new Error("boom");
  },
});

describe("stub connectors", () => {
  test("cover the four planned risk sources", () => {
    expect(stubConnectors.map((c) => c.source).sort()).toEqual(["cve", "news", "sec-edgar", "weather"]);
  });

  test("are deterministic per symbol and clearly labelled as stubs", async () => {
    const symbols = ["AAPL", "MSFT", "TSLA", "XOM", "KO", "JPM", "NVDA", "PFE", "BA", "GE", "F", "T"];
    const run = async () => (await Promise.all(symbols.map((s) => assess(s, stubConnectors)))).map((r) => r.findings);
    const first = await run();
    expect(await run()).toEqual(first);

    const all = first.flat();
    expect(all.length).toBeGreaterThan(0);
    expect(all.length).toBeLessThan(symbols.length * stubConnectors.length);
    for (const f of all) {
      expect(["low", "medium", "high"]).toContain(f.severity);
      expect(f.reason).toStartWith("[stub]");
    }
  });
});

describe("assess", () => {
  test("collects findings from every connector", async () => {
    const r = await assess("AAA", [fixed("a"), fixed("b")]);
    expect(r.findings.map((f) => f.source)).toEqual(["a", "b"]);
    expect(r.errors).toEqual([]);
  });

  test("a failing connector is reported without hiding the others", async () => {
    const r = await assess("AAA", [broken("a"), fixed("b")]);
    expect(r.findings.map((f) => f.source)).toEqual(["b"]);
    expect(r.errors).toEqual(["a: boom"]);
  });
});

describe("risk store", () => {
  test("saves flags idempotently and lists them by prediction and symbol", () => {
    const s = memStore();
    const f = { predictionId: "1", symbol: "AAA", ...finding("a") };
    s.saveFlags([f, f, { ...f, predictionId: "2", symbol: "BBB" }]);
    expect(s.flagsFor("1")).toHaveLength(1);
    expect(s.list("AAA", 10)).toHaveLength(1);
    expect(s.list(undefined, 10)).toHaveLength(2);
  });

  test("tracks which predictions have been assessed", () => {
    const s = memStore();
    expect(s.isAssessed("1")).toBe(false);
    s.markAssessed("1");
    expect(s.isAssessed("1")).toBe(true);
  });
});

describe("risk resolvers", () => {
  test("Prediction.flags assesses once, stores the result and then reuses it", async () => {
    let calls = 0;
    const counting: Connector = {
      source: "c",
      check: async () => {
        calls++;
        return [finding("c")];
      },
    };
    const r = createResolvers({ store: memStore(), connectors: [counting] });
    const first = await r.Prediction.flags({ id: "7", symbol: "AAA" });
    const second = await r.Prediction.flags({ id: "7", symbol: "AAA" });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ predictionId: "7", symbol: "AAA", source: "c", severity: "medium" });
    expect(second).toEqual(first);
    expect(calls).toBe(1);
  });

  test("a prediction with no findings is still only assessed once", async () => {
    let calls = 0;
    const quiet: Connector = { source: "q", check: async () => (calls++, []) };
    const r = createResolvers({ store: memStore(), connectors: [quiet] });
    expect(await r.Prediction.flags({ id: "1", symbol: "AAA" })).toEqual([]);
    await r.Prediction.flags({ id: "1", symbol: "AAA" });
    expect(calls).toBe(1);
  });

  test("a connector failure keeps the good flags and is retried next time", async () => {
    let healthy = false;
    const flaky: Connector = {
      source: "flaky",
      check: async () => {
        if (!healthy) throw new Error("down");
        return [finding("flaky")];
      },
    };
    const r = createResolvers({ store: memStore(), connectors: [fixed("ok"), flaky] });
    expect((await r.Prediction.flags({ id: "1", symbol: "AAA" })).map((f: any) => f.source)).toEqual(["ok"]);
    healthy = true;
    expect((await r.Prediction.flags({ id: "1", symbol: "AAA" })).map((f: any) => f.source).sort()).toEqual([
      "flaky",
      "ok",
    ]);
  });

  test("Query.flags lists stored flags for a normalized symbol", async () => {
    const r = createResolvers({ store: memStore(), connectors: [fixed("a")] });
    await r.Prediction.flags({ id: "1", symbol: "AAA" });
    await r.Prediction.flags({ id: "2", symbol: "BBB" });
    expect(r.Query.flags(null, { symbol: " aaa ", limit: 10 })).toHaveLength(1);
    expect(r.Query.flags(null, { limit: 10 })).toHaveLength(2);
  });
});
