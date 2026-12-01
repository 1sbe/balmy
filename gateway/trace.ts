import { Database } from "bun:sqlite";
import { GraphQLError, print, type DocumentNode, type ValidationRule } from "graphql";

export interface Span {
  traceId: string;
  spanId: string;
  kind: "request" | "subgraph";
  subgraph: string | null;
  operation: string | null;
  query: string;
  startMs: number;
  durationMs: number;
  status: "ok" | "error";
  error: string | null;
}

export function createTraceStore(path: string, opts: { maxSpans?: number } = {}) {
  const maxSpans = opts.maxSpans ?? 5000;
  const db = new Database(path, { create: true });
  db.run(`CREATE TABLE IF NOT EXISTS traces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trace_id TEXT NOT NULL, span_id TEXT NOT NULL, kind TEXT NOT NULL,
    subgraph TEXT, operation TEXT, query TEXT NOT NULL,
    start_ms REAL NOT NULL, duration_ms REAL NOT NULL,
    status TEXT NOT NULL, error TEXT
  )`);
  db.run("CREATE INDEX IF NOT EXISTS idx_traces_trace ON traces(trace_id)");

  const fromRow = (r: any): Span => ({
    traceId: r.trace_id, spanId: r.span_id, kind: r.kind, subgraph: r.subgraph,
    operation: r.operation, query: r.query, startMs: r.start_ms, durationMs: r.duration_ms,
    status: r.status, error: r.error,
  });

  const listeners = new Set<(s: Span) => void>();

  return {
    record(s: Span) {
      db.run(
        `INSERT INTO traces (trace_id, span_id, kind, subgraph, operation, query, start_ms, duration_ms, status, error)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [s.traceId, s.spanId, s.kind, s.subgraph, s.operation, s.query, s.startMs, s.durationMs, s.status, s.error],
      );
      db.run("DELETE FROM traces WHERE id <= (SELECT MAX(id) FROM traces) - ?", [maxSpans]);
      for (const fn of listeners) {
        try {
          fn(s);
        } catch {
          // a broken listener (e.g. a dead SSE client) must not fail the request being traced
        }
      }
    },
    recent(limit = 100): Span[] {
      return db.query("SELECT * FROM traces ORDER BY id DESC LIMIT ?").all(limit).map(fromRow);
    },
    byTrace(traceId: string): Span[] {
      return db.query("SELECT * FROM traces WHERE trace_id=? ORDER BY start_ms, id").all(traceId).map(fromRow);
    },
    subscribe(fn: (s: Span) => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    close: () => db.close(),
  };
}

export type TraceStore = ReturnType<typeof createTraceStore>;

const errorText = (result: any): string | null =>
  result?.errors?.length
    ? result.errors.map((e: any) => `${e.message}${e.path?.length ? ` (field: ${e.path.join(".")})` : ""}`).join("; ")
    : null;

const operationName = (doc: DocumentNode | undefined, explicit?: string | null) =>
  explicit ??
  ((doc?.definitions.find((d) => d.kind === "OperationDefinition") as any)?.name?.value ?? null);

export const requireNamedOperations: ValidationRule = (context) => ({
  OperationDefinition(node) {
    if (!node.name) context.reportError(new GraphQLError("GraphQL operations must be named.", { nodes: node }));
  },
});

/** Gateway plugin that records one span per client request and one per subgraph call. */
export function createTracePlugin(store: TraceStore, clock: () => number = Date.now) {
  return {
    onValidate({ addValidationRule }: any) {
      addValidationRule(requireNamedOperations);
    },
    onExecute({ args, extendContext }: any) {
      const traceId = crypto.randomUUID();
      const start = clock();
      extendContext({ traceId });
      return {
        onExecuteDone({ result }: any) {
          const error = errorText(result);
          store.record({
            traceId, spanId: crypto.randomUUID(), kind: "request", subgraph: null,
            operation: operationName(args.document, args.operationName),
            query: print(args.document),
            startMs: start, durationMs: clock() - start,
            status: error ? "error" : "ok", error,
          });
        },
      };
    },
    onSubgraphExecute({ subgraphName, executionRequest }: any) {
      const start = clock();
      return ({ result }: any) => {
        const error = errorText(result);
        store.record({
          traceId: executionRequest.context?.traceId ?? "unknown",
          spanId: crypto.randomUUID(), kind: "subgraph", subgraph: subgraphName,
          operation: operationName(executionRequest.document, executionRequest.operationName),
          query: print(executionRequest.document),
          startMs: start, durationMs: clock() - start,
          status: error ? "error" : "ok", error,
        });
      };
    },
  };
}
