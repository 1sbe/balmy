import { serveSubgraph } from "../../lib/subgraph";
import { createGatewayClient, createGrader, createTick } from "./grader";
import { createResolvers, sdl } from "./schema";
import { openStore } from "./store";

const store = openStore(process.env.BACKTEST_DB ?? "backtest.sqlite");
const client = createGatewayClient(process.env.GATEWAY_URL ?? "http://localhost:4000/graphql");
const grader = createGrader({ store, ...client });

serveSubgraph({
  name: "backtest",
  port: Number(process.env.BACKTEST_PORT ?? 4003),
  sdl,
  entities: ["Ticker", "Prediction"],
  resolvers: createResolvers({ store, grader }),
});

// The gateway comes up after the subgraphs, so the first run waits for it; failures are retried next tick.
const intervalMs = Number(process.env.GRADE_INTERVAL_MS ?? 60 * 60 * 1000);
const tick = createTick(async () => {
  const { grades, errors } = await grader.runOnce();
  if (grades.length || errors.length) {
    console.log(`[backtest] graded ${grades.length} prediction(s)${errors.length ? `, ${errors.length} error(s): ${errors.join(" | ")}` : ""}`);
  }
});
setTimeout(tick, 15_000);
setInterval(tick, intervalMs);
