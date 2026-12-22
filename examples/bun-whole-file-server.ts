// A Bun product with a .tsx file, and with one file that cannot be instrumented (unreadable.js).
import { hasQuote } from "./unreadable.js";
import { Widget } from "./widget.tsx";

function ownFunction() {
  return "own";
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 0),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/widget") return Response.json({ widget: Widget({ label: "w", items: ["a"] }), own: ownFunction() });
    if (url.pathname === "/quote") return Response.json({ quote: hasQuote('"') });
    return Response.json({ error: "not found" }, { status: 404 });
  },
});

console.info(`listening ${server.port}`);
