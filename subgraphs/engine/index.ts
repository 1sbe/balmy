import { serveSubgraph } from "../../lib/subgraph";
import { createResolvers, sdl } from "./schema";
import { openStore } from "./store";

const store = openStore(process.env.ENGINE_DB ?? "engine.sqlite");

serveSubgraph({
  name: "engine",
  port: Number(process.env.ENGINE_PORT ?? 4002),
  sdl,
  entities: ["Ticker", "Prediction"],
  resolvers: createResolvers(store),
});
