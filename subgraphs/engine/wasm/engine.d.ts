export interface EngineModule {
  HEAPF64: Float64Array;
  HEAP32: Int32Array;
  _malloc(bytes: number): number;
  _free(ptr: number): void;
  _predictPricesC(prices: number, length: number, days: number, topK: number, outLen: number): number;
  _predictItoMCv2(
    prices: number, length: number, days: number, topK: number, numPaths: number,
    meanReversion: number, outDays: number, outPaths: number,
  ): number;
  _freePredictions(ptr: number): void;
}

export default function createEngineModule(): Promise<EngineModule>;
