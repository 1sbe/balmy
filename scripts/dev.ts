// Spawns every subgraph, composes the supergraph, then starts the gateway.
const subgraphs = ["market", "engine", "backtest", "risk"];

// The engine imports the compiled WASM, so build it on first run.
const build = Bun.spawn(["bun", "scripts/build-wasm.ts", "--if-missing"], { stdout: "inherit", stderr: "inherit" });
if ((await build.exited) !== 0) process.exit(1);

const procs: Bun.Subprocess[] = [];
const spawn = (cmd: string[]) =>
  procs.push(Bun.spawn(cmd, { stdout: "inherit", stderr: "inherit", env: process.env }));

for (const name of subgraphs) spawn(["bun", `subgraphs/${name}/index.ts`]);

await Bun.sleep(1500);
const compose = Bun.spawn(
  ["bunx", "mesh-compose", "-c", "gateway/mesh.config.ts", "-o", "gateway/supergraph.graphql"],
  { stdout: "inherit", stderr: "inherit" },
);
if ((await compose.exited) !== 0) {
  procs.forEach((p) => p.kill());
  process.exit(1);
}

spawn(["bun", "gateway/main.ts"]);

const stop = () => {
  procs.forEach((p) => p.kill());
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
await Promise.all(procs.map((p) => p.exited));
