import createEngineModule, { type EngineModule } from "./wasm/engine.js";
import { GraphQLError } from "graphql";

// The C++ DFT is O(N^2); refuse inputs that would stall the process.
export const MAX_PRICES = 1000;
export const MAX_DAYS = 365;

export interface Band {
  day: number;
  p5: number;
  p50: number;
  p95: number;
  mean: number;
}

export interface MonteCarloResult {
  days: number;
  paths: number;
  bands: Band[];
}

let modulePromise: Promise<EngineModule> | undefined;
export const loadEngine = () => (modulePromise ??= createEngineModule());

function validate(prices: number[], days: number, topK: number) {
  if (prices.length < 2) throw new GraphQLError("need at least 2 prices");
  if (prices.length > MAX_PRICES) throw new GraphQLError(`at most ${MAX_PRICES} prices supported`);
  if (!prices.every(Number.isFinite)) throw new GraphQLError("prices must be finite numbers");
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new GraphQLError(`days must be an integer from 1 to ${MAX_DAYS}`);
  }
  if (!Number.isInteger(topK) || topK < 1) throw new GraphQLError("topK must be a positive integer");
}

// Copies prices into WASM memory, runs fn, and always frees what it allocated.
async function withPrices<T>(
  prices: number[],
  nInts: number,
  fn: (m: EngineModule, pricesPtr: number, intsPtr: number) => T,
): Promise<T> {
  const m = await loadEngine();
  const pricesPtr = m._malloc(prices.length * 8);
  const intsPtr = m._malloc(nInts * 4);
  try {
    // HEAPF64/HEAP32 are re-read each call because memory growth replaces the views
    m.HEAPF64.set(prices, pricesPtr / 8);
    return fn(m, pricesPtr, intsPtr);
  } finally {
    m._free(pricesPtr);
    m._free(intsPtr);
  }
}

/** Deterministic DFT extrapolation of the next `days` prices. */
export async function predictDft(prices: number[], days: number, topK: number): Promise<number[]> {
  validate(prices, days, topK);
  return withPrices(prices, 1, (m, pricesPtr, outPtr) => {
    const ptr = m._predictPricesC(pricesPtr, prices.length, days, topK, outPtr);
    const n = m.HEAP32[outPtr / 4]!;
    if (!ptr) return [];
    const out = Array.from(m.HEAPF64.subarray(ptr / 8, ptr / 8 + n));
    m._freePredictions(ptr);
    return out;
  });
}

function quantile(sorted: number[], q: number) {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** Ito Monte Carlo around the DFT trend, reduced to per-day percentile bands. */
export async function predictMonteCarlo(
  prices: number[],
  days: number,
  topK: number,
  numPaths: number,
  meanReversion = true,
): Promise<MonteCarloResult> {
  validate(prices, days, topK);
  if (!Number.isInteger(numPaths) || numPaths < 1 || numPaths > 10_000) {
    throw new GraphQLError("numPaths must be an integer between 1 and 10000");
  }
  return withPrices(prices, 2, (m, pricesPtr, outPtr) => {
    const ptr = m._predictItoMCv2(
      pricesPtr, prices.length, days, topK, numPaths, meanReversion ? 1 : 0, outPtr, outPtr + 4,
    );
    const outDays = m.HEAP32[outPtr / 4]!;
    const outPaths = m.HEAP32[outPtr / 4 + 1]!;
    if (!ptr) return { days: 0, paths: 0, bands: [] };

    const base = ptr / 8;
    const bands: Band[] = [];
    for (let d = 0; d < outDays; d++) {
      // layout is paths[p + d * numPaths]
      const col = Array.from(m.HEAPF64.subarray(base + d * outPaths, base + (d + 1) * outPaths)).sort(
        (a, b) => a - b,
      );
      bands.push({
        day: d + 1,
        p5: quantile(col, 0.05),
        p50: quantile(col, 0.5),
        p95: quantile(col, 0.95),
        mean: col.reduce((s, v) => s + v, 0) / col.length,
      });
    }
    m._freePredictions(ptr);
    return { days: outDays, paths: outPaths, bands };
  });
}
