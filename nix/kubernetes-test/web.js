// The outer and the innermost service: Node. It knows nothing of traces; /store shows the headers it got.
const http = require("node:http");

function burnNode(until) {
  let sum = 0;
  while (Date.now() < until) for (let i = 0; i < 1e6; i++) sum += i % 7;
  return sum;
}

http
  .createServer((req, res) => {
    if (req.url === "/store") return res.end(JSON.stringify({ traceparent: req.headers.traceparent ?? null }));
    if (req.url === "/burn") return res.end(String(burnNode(Date.now() + 5000)));
    http
      .get(`${process.env.API}/api`, (up) => {
        let body = "";
        up.on("data", (c) => (body += c));
        up.on("end", () => res.end(`web(${body})`));
      })
      .on("error", (err) => res.writeHead(502).end(err.message));
  })
  .listen(8080);
