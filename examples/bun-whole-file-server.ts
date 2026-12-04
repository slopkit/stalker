// A Bun product with one file that cannot be instrumented (widget.tsx).
import { widget } from "./widget.tsx";

function ownFunction() {
  return "own";
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 0),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/widget") return Response.json({ widget: widget("w"), own: ownFunction() });
    return Response.json({ error: "not found" }, { status: 404 });
  },
});

console.info(`listening ${server.port}`);
