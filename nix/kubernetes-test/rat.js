// Stands in for rat's OTLP routes, with rat's rules (docs/rat.md): JSON only, no compression, and
// bodies up to 32 KiB (16 MiB for profiles). GET /seen returns the accepted and refused requests.
const http = require("node:http");
const seen = [];

http
  .createServer((req, res) => {
    if (req.url === "/seen") return res.end(JSON.stringify(seen));
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const limit = req.url.includes("profiles") ? 16 << 20 : 32 << 10;
      const entry = { path: req.url, bytes: raw.length, status: 200, body: null };
      if (raw.length > limit) entry.status = 413;
      else if (req.headers["content-encoding"]) entry.status = 400;
      else
        try {
          entry.body = JSON.parse(raw);
        } catch {
          entry.status = 400;
        }
      seen.push(entry);
      res.writeHead(entry.status).end("{}");
    });
  })
  .listen(7410);
