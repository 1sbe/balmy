import { join } from "node:path";
import type { TraceStore } from "./trace";

const DASHBOARD_DIR = join(import.meta.dir, "..", "dashboard");
const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/model.js": { file: "model.js", type: "text/javascript; charset=utf-8" },
  "/chart.js": { file: "chart.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

const HEARTBEAT_MS = 15_000;

export function createApp(opts: { store: TraceStore; gatewayFetch: (req: Request) => Response | Promise<Response> }) {
  const { store, gatewayFetch } = opts;

  function events(): Response {
    const encoder = new TextEncoder();
    let cleanup = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": connected\n\n"));
        const off = store.subscribe((span) =>
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(span)}\n\n`)),
        );
        const beat = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), HEARTBEAT_MS);
        cleanup = () => {
          off();
          clearInterval(beat);
        };
      },
      cancel: () => cleanup(),
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  }

  return {
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const { pathname } = url;

      if (pathname === "/graphql") return gatewayFetch(req);
      if (pathname === "/events") return events();

      if (pathname === "/api/traces") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 100) || 100, 1), 1000);
        return Response.json(store.recent(limit));
      }
      const trace = pathname.match(/^\/api\/traces\/([^/]+)$/);
      if (trace) return Response.json(store.byTrace(decodeURIComponent(trace[1]!)));

      const asset = STATIC[pathname];
      if (asset) {
        return new Response(Bun.file(join(DASHBOARD_DIR, asset.file)), {
          headers: { "content-type": asset.type },
        });
      }
      return new Response("Not found", { status: 404 });
    },
  };
}
