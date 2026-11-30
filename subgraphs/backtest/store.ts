import { Database } from "bun:sqlite";
import type { Fold, Grade } from "./grading";

export interface BacktestRecord {
  symbol: string;
  horizon: number;
  step: number;
  topK: number;
  numPaths: number;
  folds: Fold[];
  avgMapeDft: number;
  avgMapeMedian: number;
  directionAccuracy: number;
  avgBandCoverage: number;
}

export type StoredBacktest = BacktestRecord & { id: number; createdAt: number };

export function openStore(path: string) {
  const db = new Database(path, { create: true });
  db.run(`CREATE TABLE IF NOT EXISTS grades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    prediction_id TEXT NOT NULL, symbol TEXT NOT NULL, horizon_days INTEGER NOT NULL,
    graded_at INTEGER NOT NULL, days_compared INTEGER NOT NULL,
    mape_dft REAL NOT NULL, mape_median REAL NOT NULL,
    direction_hit INTEGER NOT NULL, band_coverage REAL NOT NULL,
    UNIQUE (prediction_id, horizon_days)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS backtests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL, symbol TEXT NOT NULL,
    horizon INTEGER NOT NULL, step INTEGER NOT NULL, top_k INTEGER NOT NULL, num_paths INTEGER NOT NULL,
    folds TEXT NOT NULL,
    avg_mape_dft REAL NOT NULL, avg_mape_median REAL NOT NULL,
    direction_accuracy REAL NOT NULL, avg_band_coverage REAL NOT NULL
  )`);

  const gradeFromRow = (r: any): Grade => ({
    predictionId: r.prediction_id, symbol: r.symbol, horizonDays: r.horizon_days, gradedAt: r.graded_at,
    daysCompared: r.days_compared, mapeDft: r.mape_dft, mapeMedian: r.mape_median,
    directionHit: !!r.direction_hit, bandCoverage: r.band_coverage,
  });
  const backtestFromRow = (r: any): StoredBacktest => ({
    id: r.id, createdAt: r.created_at, symbol: r.symbol, horizon: r.horizon, step: r.step,
    topK: r.top_k, numPaths: r.num_paths, folds: JSON.parse(r.folds),
    avgMapeDft: r.avg_mape_dft, avgMapeMedian: r.avg_mape_median,
    directionAccuracy: r.direction_accuracy, avgBandCoverage: r.avg_band_coverage,
  });

  return {
    saveGrades(grades: Grade[]) {
      const insert = db.prepare(
        `INSERT OR IGNORE INTO grades (prediction_id, symbol, horizon_days, graded_at, days_compared,
           mape_dft, mape_median, direction_hit, band_coverage) VALUES (?,?,?,?,?,?,?,?,?)`,
      );
      db.transaction(() => {
        for (const g of grades) {
          insert.run(
            g.predictionId, g.symbol, g.horizonDays, g.gradedAt, g.daysCompared,
            g.mapeDft, g.mapeMedian, g.directionHit ? 1 : 0, g.bandCoverage,
          );
        }
      })();
    },
    gradedKeys(): Set<string> {
      const rows = db.query("SELECT prediction_id, horizon_days FROM grades").all() as any[];
      return new Set(rows.map((r) => `${r.prediction_id}:${r.horizon_days}`));
    },
    gradesFor(predictionId: string): Grade[] {
      return db.query("SELECT * FROM grades WHERE prediction_id=? ORDER BY horizon_days").all(predictionId).map(gradeFromRow);
    },
    listGrades(symbol: string | undefined, limit: number): Grade[] {
      const rows = symbol
        ? db.query("SELECT * FROM grades WHERE symbol=? ORDER BY graded_at DESC, id DESC LIMIT ?").all(symbol, limit)
        : db.query("SELECT * FROM grades ORDER BY graded_at DESC, id DESC LIMIT ?").all(limit);
      return rows.map(gradeFromRow);
    },
    saveBacktest(b: BacktestRecord): StoredBacktest {
      const createdAt = Date.now();
      const res = db.run(
        `INSERT INTO backtests (created_at, symbol, horizon, step, top_k, num_paths, folds,
           avg_mape_dft, avg_mape_median, direction_accuracy, avg_band_coverage) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [
          createdAt, b.symbol, b.horizon, b.step, b.topK, b.numPaths, JSON.stringify(b.folds),
          b.avgMapeDft, b.avgMapeMedian, b.directionAccuracy, b.avgBandCoverage,
        ],
      );
      return { ...b, id: Number(res.lastInsertRowid), createdAt };
    },
    getBacktest(id: number): StoredBacktest | null {
      const r = db.query("SELECT * FROM backtests WHERE id=?").get(id);
      return r ? backtestFromRow(r) : null;
    },
    listBacktests(symbol: string | undefined, limit: number): StoredBacktest[] {
      const rows = symbol
        ? db.query("SELECT * FROM backtests WHERE symbol=? ORDER BY id DESC LIMIT ?").all(symbol, limit)
        : db.query("SELECT * FROM backtests ORDER BY id DESC LIMIT ?").all(limit);
      return rows.map(backtestFromRow);
    },
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;
