import { Database } from "bun:sqlite";
import type { Finding } from "./connectors";

export interface FlagInput extends Finding {
  predictionId: string;
  symbol: string;
}

export type Flag = FlagInput & { id: number; createdAt: number };

export function openStore(path: string) {
  const db = new Database(path, { create: true });
  db.run(`CREATE TABLE IF NOT EXISTS flags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    prediction_id TEXT NOT NULL, symbol TEXT NOT NULL, source TEXT NOT NULL,
    severity TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE (prediction_id, source, reason)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS assessed (prediction_id TEXT PRIMARY KEY, assessed_at INTEGER NOT NULL)`);

  const fromRow = (r: any): Flag => ({
    id: r.id, predictionId: r.prediction_id, symbol: r.symbol, source: r.source,
    severity: r.severity, reason: r.reason, createdAt: r.created_at,
  });
  const insert = db.prepare(
    `INSERT OR IGNORE INTO flags (prediction_id, symbol, source, severity, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  );

  return {
    saveFlags(flags: FlagInput[]) {
      const now = Date.now();
      db.transaction(() => {
        for (const f of flags) insert.run(f.predictionId, f.symbol, f.source, f.severity, f.reason, now);
      })();
    },
    flagsFor: (predictionId: string): Flag[] =>
      db.query("SELECT * FROM flags WHERE prediction_id = ? ORDER BY id").all(predictionId).map(fromRow),
    list: (symbol: string | undefined, limit: number): Flag[] =>
      db
        .query(`SELECT * FROM flags ${symbol ? "WHERE symbol = ?" : ""} ORDER BY id DESC LIMIT ?`)
        .all(...(symbol ? [symbol, limit] : [limit]))
        .map(fromRow),
    isAssessed: (predictionId: string) =>
      db.query("SELECT 1 FROM assessed WHERE prediction_id = ?").get(predictionId) !== null,
    markAssessed: (predictionId: string) =>
      void db.run("INSERT OR IGNORE INTO assessed (prediction_id, assessed_at) VALUES (?, ?)", [predictionId, Date.now()]),
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;
