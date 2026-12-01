// A Bun product with no Stalker code in it. Run with:
//   bun --preload @slopkit/stalker/register examples/bun-server.ts
// Two code paths that only ever run for their own route, so Function Coverage can tell them apart.
function onlyInA() {
  return "a";
}
function onlyInB() {
  return "b";
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 0),
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/echo") {
      return Response.json({
        traceparent: req.headers.get("traceparent"),
        baggage: req.headers.get("baggage"),
      });
    }
    if (url.pathname === "/path-a") return Response.json({ path: onlyInA() });
    if (url.pathname === "/path-b") return Response.json({ path: onlyInB() });
    console.log("handling", url.pathname);
    if (url.pathname === "/work") {
      // Bun's native fetch
      const echo = await (await fetch(`http://127.0.0.1:${server.port}/echo`)).json();
      return Response.json({ echo });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  },
});

console.info(`listening ${server.port}`);
