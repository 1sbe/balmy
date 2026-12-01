import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../gateway/server";
import { createTraceStore, type Span } from "../gateway/trace";

const span = (id: string): Span => ({
  traceId: "t", spanId: id, kind: "subgraph", subgraph: "market", operation: "Q",
  query: "{ a }", startMs: 1, durationMs: 2, status: "ok", error: null,
});

const stores: ReturnType<typeof createTraceStore>[] = [];
function setup() {
  const store = createTraceStore(":memory:");
  stores.push(store);
  const gatewayCalls: Request[] = [];
  const app = createApp({
    store,
    gatewayFetch: async (req) => {
      gatewayCalls.push(req);
      return Response.json({ data: { ok: true } });
    },
  });
  return { store, app, gatewayCalls };
}
afterEach(() => stores.splice(0).forEach((s) => s.close()));

const get = (app: ReturnType<typeof createApp>, path: string) => app.fetch(new Request(`http://x${path}`));

describe("dashboard server", () => {
  test("serves the dashboard page at /", async () => {
    const res = await get(setup().app, "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("balmy");
  });

  test("serves every script the dashboard imports", async () => {
    for (const path of ["/app.js", "/chart.js", "/model.js"]) {
      const res = await get(setup().app, path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("javascript");
    }
  });

  test("lists recent traces as JSON", async () => {
    const { app, store } = setup();
    store.record(span("a"));
    const body = (await (await get(app, "/api/traces")).json()) as Span[];
    expect(body.map((s) => s.spanId)).toEqual(["a"]);
  });

  test("can load the full retained span history", async () => {
    const { app, store } = setup();
    for (let index = 0; index < 1001; index++) store.record(span(String(index)));
    const body = (await (await get(app, "/api/traces?limit=5000")).json()) as Span[];
    expect(body).toHaveLength(1001);
  });

  test("returns a single trace's spans", async () => {
    const { app, store } = setup();
    store.record(span("a"));
    store.record({ ...span("b"), traceId: "other" });
    const body = (await (await get(app, "/api/traces/t")).json()) as Span[];
    expect(body.map((s) => s.spanId)).toEqual(["a"]);
  });

  test("forwards /graphql to the gateway", async () => {
    const { app, gatewayCalls } = setup();
    const res = await app.fetch(
      new Request("http://x/graphql", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }),
    );
    expect(await res.json()).toEqual({ data: { ok: true } });
    expect(gatewayCalls).toHaveLength(1);
  });

  test("returns 404 for unknown paths", async () => {
    expect((await get(setup().app, "/nope")).status).toBe(404);
  });

  test("streams new spans over SSE", async () => {
    const { app, store } = setup();
    const res = await get(app, "/events");
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    store.record(span("live"));
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("live")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    await reader.cancel();
    const line = text.split("\n").find((l) => l.startsWith("data: "))!;
    expect(JSON.parse(line.slice(6)).spanId).toBe("live");
  });

  test("stops notifying once the SSE client disconnects", async () => {
    const { app, store } = setup();
    const res = await get(app, "/events");
    const reader = res.body!.getReader();
    await reader.read(); // initial comment
    await reader.cancel();
    expect(() => store.record(span("after"))).not.toThrow();
  });
});
