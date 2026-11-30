import { describe, expect, test } from "bun:test";
import { MAX_PRICES, predictDft, predictMonteCarlo } from "../subgraphs/engine/engine";

const sine = (n: number) => Array.from({ length: n }, (_, i) => 100 + 5 * Math.sin((2 * Math.PI * i) / 20));

describe("predictDft", () => {
  test("with every frequency kept, it replays the series periodically", async () => {
    const prices = sine(40);
    const out = await predictDft(prices, 3, prices.length);
    out.forEach((v, i) => expect(v).toBeCloseTo(prices[i]!, 6));
  });

  test("a constant series extrapolates as a constant", async () => {
    const out = await predictDft(Array(30).fill(50), 5, 1);
    out.forEach((v) => expect(v).toBeCloseTo(50, 6));
  });

  test("topK larger than the series is clamped", async () => {
    expect(await predictDft(sine(10), 2, 999)).toHaveLength(2);
  });

  test("is deterministic", async () => {
    expect(await predictDft(sine(60), 5, 4)).toEqual(await predictDft(sine(60), 5, 4));
  });
});

describe("predictMonteCarlo", () => {
  test("returns ordered, positive bands for each day", async () => {
    const r = await predictMonteCarlo(sine(60), 7, 4, 500);
    expect(r.days).toBe(7);
    expect(r.paths).toBe(500);
    expect(r.bands.map((b) => b.day)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    for (const b of r.bands) {
      expect(b.p5).toBeGreaterThan(0);
      expect(b.p5).toBeLessThanOrEqual(b.p50);
      expect(b.p50).toBeLessThanOrEqual(b.p95);
    }
  });

  test("works with mean reversion off", async () => {
    const r = await predictMonteCarlo(sine(60), 3, 4, 50, false);
    expect(r.bands).toHaveLength(3);
  });

  test("repeated calls do not leak or corrupt WASM memory", async () => {
    for (let i = 0; i < 200; i++) await predictMonteCarlo(sine(30), 5, 3, 200);
    const r = await predictMonteCarlo(sine(30), 5, 3, 200);
    expect(r.bands[0]!.p50).toBeGreaterThan(0);
  });
});

describe("input validation", () => {
  test.each([
    ["too few prices", [1], 1, 1],
    ["non-finite price", [1, NaN, 3], 1, 1],
    ["zero days", [1, 2, 3], 0, 1],
    ["fractional topK", [1, 2, 3], 1, 1.5],
    ["too many prices", Array(MAX_PRICES + 1).fill(1), 1, 1],
  ])("rejects %s", async (_name, prices, days, topK) => {
    await expect(predictDft(prices as number[], days as number, topK as number)).rejects.toThrow();
  });

  test("rejects out-of-range numPaths", async () => {
    await expect(predictMonteCarlo(sine(10), 1, 1, 0)).rejects.toThrow();
    await expect(predictMonteCarlo(sine(10), 1, 1, 10_001)).rejects.toThrow();
  });
});
