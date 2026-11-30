import { Database } from "bun:sqlite";
import type { Band } from "./engine";

export interface StoredPrediction {
  id: number;
  symbol: string;
  createdAt: number;
  days: number;
  topK: number;
  numPaths: number;
  meanReversion: boolean;
  basePrice: number;
  inputPrices: number[];
  dft: number[];
  bands: Band[];
}

export type NewPrediction = Omit<StoredPrediction, "id" | "createdAt"> & { createdAt?: number };

export function openStore(path: string) {
  const db = new Database(path, { create: true });
  db.run(`CREATE TABLE IF NOT EXISTS predictions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    days INTEGER NOT NULL, top_k INTEGER NOT NULL, num_paths INTEGER NOT NULL,
    mean_reversion INTEGER NOT NULL,
    base_price REAL NOT NULL,
    input_prices TEXT NOT NULL, dft TEXT NOT NULL, bands TEXT NOT NULL
  )`);
  db.run("CREATE INDEX IF NOT EXISTS idx_predictions_symbol ON predictions(symbol, created_at)");

  const fromRow = (r: any): StoredPrediction => ({
    id: r.id,
    symbol: r.symbol,
    createdAt: r.created_at,
    days: r.days,
    topK: r.top_k,
    numPaths: r.num_paths,
    meanReversion: !!r.mean_reversion,
    basePrice: r.base_price,
    inputPrices: JSON.parse(r.input_prices),
    dft: JSON.parse(r.dft),
    bands: JSON.parse(r.bands),
  });

  return {
    save(p: NewPrediction): StoredPrediction {
      const createdAt = p.createdAt ?? Date.now();
      const res = db.run(
        `INSERT INTO predictions (symbol, created_at, days, top_k, num_paths, mean_reversion,
           base_price, input_prices, dft, bands) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [
          p.symbol, createdAt, p.days, p.topK, p.numPaths, p.meanReversion ? 1 : 0,
          p.basePrice, JSON.stringify(p.inputPrices), JSON.stringify(p.dft), JSON.stringify(p.bands),
        ],
      );
      return { ...p, id: Number(res.lastInsertRowid), createdAt };
    },
    get(id: number): StoredPrediction | null {
      const r = db.query("SELECT * FROM predictions WHERE id=?").get(id);
      return r ? fromRow(r) : null;
    },
    list(symbol?: string, limit = 20): StoredPrediction[] {
      const rows = symbol
        ? db.query("SELECT * FROM predictions WHERE symbol=? ORDER BY id DESC LIMIT ?").all(symbol, limit)
        : db.query("SELECT * FROM predictions ORDER BY id DESC LIMIT ?").all(limit);
      return rows.map(fromRow);
    },
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;
