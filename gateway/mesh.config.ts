import { defineConfig, loadGraphQLHTTPSubgraph } from "@graphql-mesh/compose-cli";

const url = (name: string, port: number) =>
  process.env[`${name.toUpperCase()}_URL`] ?? `http://localhost:${port}/graphql`;

export const composeConfig = defineConfig({
  subgraphs: [
    { sourceHandler: loadGraphQLHTTPSubgraph("market", { endpoint: url("market", 4001) }) },
    { sourceHandler: loadGraphQLHTTPSubgraph("engine", { endpoint: url("engine", 4002) }) },
    { sourceHandler: loadGraphQLHTTPSubgraph("backtest", { endpoint: url("backtest", 4003) }) },
    { sourceHandler: loadGraphQLHTTPSubgraph("risk", { endpoint: url("risk", 4004) }) },
  ],
});
