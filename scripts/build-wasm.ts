// Compiles subgraphs/engine/wasm/engine.cpp to engine.js + engine.wasm (requires emcc on PATH).
// Pass --if-missing to skip the build when the output already exists.
const dir = "subgraphs/engine/wasm";
if (process.argv.includes("--if-missing") && (await Bun.file(`${dir}/engine.wasm`).exists())) {
  process.exit(0);
}
const proc = Bun.spawn(
  [
    "emcc", `${dir}/engine.cpp`, "-O3",
    "-sMODULARIZE=1", "-sEXPORT_ES6=1", "-sENVIRONMENT=node",
    "-sALLOW_MEMORY_GROWTH=1", "-sINVOKE_RUN=0",
    "-sEXPORT_NAME=createEngineModule",
    "-sEXPORTED_FUNCTIONS=_predictPricesC,_predictItoMC,_predictItoMCv2,_freePredictions,_analyzePricesC,_malloc,_free",
    "-sEXPORTED_RUNTIME_METHODS=HEAPF64,HEAP32",
    "-o", `${dir}/engine.js`,
  ],
  { stdout: "inherit", stderr: "inherit" },
);
process.exit(await proc.exited);
