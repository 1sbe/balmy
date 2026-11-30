import { serveSubgraph } from "../../lib/subgraph";
import { createResolvers, sdl } from "./schema";
import { openStore } from "./store";

const store = openStore(process.env.RISK_DB ?? "risk.sqlite");

serveSubgraph({
  name: "risk",
  port: Number(process.env.RISK_PORT ?? 4004),
  sdl,
  entities: ["Prediction"],
  resolvers: createResolvers({ store }),
});
