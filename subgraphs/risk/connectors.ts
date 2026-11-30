export type Severity = "low" | "medium" | "high";

export interface Finding {
  source: string;
  severity: Severity;
  reason: string;
}

/** A pluggable risk source. Real implementations (SEC EDGAR, NVD, Open-Meteo, news) replace the stubs. */
export interface Connector {
  source: string;
  check(symbol: string): Promise<Finding[]>;
}

// FNV-1a: a stable hash so stub output is repeatable for a given symbol.
function hash(text: string): number {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

const SEVERITIES: Severity[] = ["low", "medium", "high"];

function stub(source: string, description: string): Connector {
  return {
    source,
    async check(symbol) {
      const h = hash(`${source}:${symbol}`);
      if (h % 3 !== 0) return [];
      return [{ source, severity: SEVERITIES[(h >>> 4) % 3]!, reason: `[stub] ${description} for ${symbol}` }];
    },
  };
}

export const stubConnectors: Connector[] = [
  stub("sec-edgar", "Recent SEC filing flagged"),
  stub("cve", "Vendor vulnerability disclosed"),
  stub("weather", "Severe weather near key facilities"),
  stub("news", "Negative news sentiment"),
];

/** Runs every connector; one failing connector is reported but never hides the others. */
export async function assess(symbol: string, connectors: Connector[]) {
  const results = await Promise.allSettled(connectors.map((c) => c.check(symbol)));
  const findings: Finding[] = [];
  const errors: string[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") findings.push(...r.value);
    else errors.push(`${connectors[i]!.source}: ${r.reason instanceof Error ? r.reason.message : r.reason}`);
  });
  return { findings, errors };
}
