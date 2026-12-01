import { afterEach, describe, expect, test } from "bun:test";
import { createGatewayRuntime } from "@graphql-hive/gateway";
import { buildSchema, parse, validate } from "graphql";
import { createTracePlugin, createTraceStore, requireNamedOperations, type Span } from "../gateway/trace";

const stores: ReturnType<typeof createTraceStore>[] = [];
const memStore = () => {
  const s = createTraceStore(":memory:");
  stores.push(s);
  return s;
};
afterEach(() => stores.splice(0).forEach((s) => s.close()));

const span = (over: Partial<Span> = {}): Span => ({
  traceId: "t1", spanId: "s1", kind: "subgraph", subgraph: "market", operation: "Q",
  query: "{ a }", startMs: 1000, durationMs: 5, status: "ok", error: null, ...over,
});

describe("trace store", () => {
  test("returns recent spans newest first and honors the limit", () => {
    const s = memStore();
    s.record(span({ spanId: "a" }));
    s.record(span({ spanId: "b" }));
    s.record(span({ spanId: "c" }));
    expect(s.recent(2).map((x) => x.spanId)).toEqual(["c", "b"]);
  });

  test("round-trips every field, including a null subgraph and an error", () => {
    const s = memStore();
    const original = span({ kind: "request", subgraph: null, status: "error", error: "boom" });
    s.record(original);
    expect(s.recent()[0]).toEqual(original);
  });

  test("groups spans by trace in start order", () => {
    const s = memStore();
    s.record(span({ traceId: "x", spanId: "late", startMs: 20 }));
    s.record(span({ traceId: "y", spanId: "other", startMs: 5 }));
    s.record(span({ traceId: "x", spanId: "early", startMs: 10 }));
    expect(s.byTrace("x").map((x) => x.spanId)).toEqual(["early", "late"]);
  });

  test("notifies subscribers until they unsubscribe", () => {
    const s = memStore();
    const seen: string[] = [];
    const off = s.subscribe((sp) => seen.push(sp.spanId));
    s.record(span({ spanId: "1" }));
    off();
    s.record(span({ spanId: "2" }));
    expect(seen).toEqual(["1"]);
  });

  test("a throwing subscriber does not break recording", () => {
    const s = memStore();
    s.subscribe(() => {
      throw new Error("bad listener");
    });
    expect(() => s.record(span())).not.toThrow();
    expect(s.recent()).toHaveLength(1);
  });

  test("prunes the oldest spans beyond the retention cap", () => {
    const s = createTraceStore(":memory:", { maxSpans: 3 });
    stores.push(s);
    for (const id of ["a", "b", "c", "d", "e"]) s.record(span({ spanId: id }));
    expect(s.recent().map((x) => x.spanId)).toEqual(["e", "d", "c"]);
  });
});

describe("trace plugin", () => {
  const doc = parse("query Forecast { ticker(symbol: \"A\") { symbol } }");

  test("requires named operations for queries and mutations", () => {
    const schema = buildSchema("type Query { ping: String } type Mutation { ping: String }");
    expect(validate(schema, parse("{ ping }"), [requireNamedOperations])[0]?.message).toContain("must be named");
    expect(validate(schema, parse("mutation { ping }"), [requireNamedOperations])).toHaveLength(1);
    expect(validate(schema, parse("query Ping { ping }"), [requireNamedOperations])).toHaveLength(0);
  });

  test("gateway rejects an unnamed query and accepts a named query", async () => {
    const store = memStore();
    const gateway = createGatewayRuntime({
      supergraph: "gateway/supergraph.graphql",
      plugins: () => [createTracePlugin(store) as any],
    });
    const request = async (query: string) => (await gateway.fetch(new Request("http://localhost/graphql", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query }),
    }))).json() as Promise<any>;
    expect((await request("{ __typename }")).errors?.[0]?.message).toContain("must be named");
    expect((await request("query GatewayCheck { __typename }")).data?.__typename).toBe("Query");
    await gateway.dispose();
  });

  test("records descriptive errors returned by a federated subgraph", async () => {
    const store = memStore();
    const market = Bun.serve({
      port: 0,
      fetch: () => Response.json({
        data: null, errors: [{ message: "Yahoo Finance returned HTTP 429 for AAPL", path: ["ticker", "candles"] }],
      }),
    });
    const supergraph = (await Bun.file("gateway/supergraph.graphql").text()).replace(
      "http://localhost:4001/graphql", `http://localhost:${market.port}/graphql`,
    );
    const gateway = createGatewayRuntime({ supergraph, plugins: () => [createTracePlugin(store) as any] });
    try {
      await gateway.fetch(new Request("http://localhost/graphql", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "query MarketFailure { ticker(symbol: \"AAPL\") { candles { close } } }" }),
      }));
      expect(store.recent().find((span) => span.subgraph === "market")?.error).toContain("HTTP 429 for AAPL");
    } finally {
      await gateway.dispose();
      market.stop(true);
    }
  });

  function setup() {
    const store = memStore();
    let t = 100;
    const plugin = createTracePlugin(store, () => (t += 10));
    return { store, plugin: plugin as any };
  }

  test("records a request span and puts the trace id in context", () => {
    const { store, plugin } = setup();
    let ctx: any;
    const hook = plugin.onExecute({
      args: { document: doc, operationName: "Forecast", contextValue: {} },
      extendContext: (c: any) => (ctx = c),
    });
    expect(typeof ctx.traceId).toBe("string");
    hook.onExecuteDone({ result: { data: {} } });

    const [s] = store.recent();
    expect(s).toMatchObject({
      traceId: ctx.traceId, kind: "request", subgraph: null, operation: "Forecast",
      status: "ok", error: null, startMs: 110, durationMs: 10,
    });
    expect(s!.query).toContain("ticker(symbol");
  });

  test("marks a request with GraphQL errors as failed", () => {
    const { store, plugin } = setup();
    const hook = plugin.onExecute({
      args: { document: doc, contextValue: {} },
      extendContext: () => {},
    });
    hook.onExecuteDone({ result: { errors: [{ message: "nope" }] } });
    expect(store.recent()[0]).toMatchObject({ status: "error", error: "nope", operation: "Forecast" });
  });

  test("includes the failing field in recorded errors", () => {
    const { store, plugin } = setup();
    const done = plugin.onSubgraphExecute({ subgraphName: "market", executionRequest: { document: doc } });
    done({ result: { errors: [{ message: "Yahoo Finance returned HTTP 429", path: ["ticker", "candles"] }] } });
    expect(store.recent()[0]?.error).toBe("Yahoo Finance returned HTTP 429 (field: ticker.candles)");
  });

  test("records subgraph spans under the request's trace id", () => {
    const { store, plugin } = setup();
    const done = plugin.onSubgraphExecute({
      subgraphName: "engine",
      executionRequest: { document: doc, context: { traceId: "T9" } },
    });
    done({ result: { data: {} } });
    expect(store.recent()[0]).toMatchObject({
      traceId: "T9", kind: "subgraph", subgraph: "engine", status: "ok", durationMs: 10,
    });
  });

  test("marks failed subgraph calls and tolerates a missing trace id", () => {
    const { store, plugin } = setup();
    const done = plugin.onSubgraphExecute({
      subgraphName: "market",
      executionRequest: { document: doc },
    });
    done({ result: { errors: [{ message: "Yahoo Finance returned 404" }, { message: "second" }] } });
    expect(store.recent()[0]).toMatchObject({
      traceId: "unknown", status: "error", error: "Yahoo Finance returned 404; second",
    });
  });
});
