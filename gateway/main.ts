import { createGatewayRuntime } from "@graphql-hive/gateway";
import { createApp } from "./server";
import { createTracePlugin, createTraceStore } from "./trace";

const port = Number(process.env.GATEWAY_PORT ?? 4000);
const store = createTraceStore(process.env.TRACE_DB ?? "traces.sqlite");

const gateway = createGatewayRuntime({
  supergraph: process.env.SUPERGRAPH ?? "gateway/supergraph.graphql",
  plugins: () => [createTracePlugin(store) as any],
});

const app = createApp({ store, gatewayFetch: (req) => gateway.fetch(req) });

Bun.serve({
  port,
  fetch: app.fetch,
  idleTimeout: 255, // keep SSE connections open between heartbeats
});
console.log(`[gateway] dashboard http://localhost:${port}/  graphql http://localhost:${port}/graphql`);

process.on("SIGTERM", () => process.exit(0));
