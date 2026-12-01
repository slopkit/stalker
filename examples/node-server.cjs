// A product with no Stalker code in it. Run with:
//   node --require @slopkit/stalker/register examples/node-server.cjs
const http = require('node:http');

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve(JSON.parse(data)));
      })
      .on('error', reject);
  });
}

// Two code paths that only ever run for their own route, so Function Coverage can tell them apart.
function onlyInA() {
  return 'a';
}
function onlyInB() {
  return 'b';
}

const server = http.createServer(async (req, res) => {
  const { port } = server.address();
  const send = (body) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  };
  if (req.url === '/echo') {
    return send({ traceparent: req.headers.traceparent ?? null, baggage: req.headers.baggage ?? null });
  }
  console.log('handling', req.url);
  if (req.url === '/work') {
    // Node's global fetch (undici)
    const echo = await (await fetch(`http://127.0.0.1:${port}/echo`)).json();
    return send({ echo });
  }
  if (req.url === '/slow') {
    await new Promise((r) => setTimeout(r, 600));
    return send({ slow: true });
  }
  if (req.url === '/path-a') return send({ path: onlyInA() });
  if (req.url === '/path-b') return send({ path: onlyInB() });
  if (req.url === '/work-http') {
    // node:http client
    return send({ echo: await getJson(`http://127.0.0.1:${port}/echo`) });
  }
  res.statusCode = 404;
  send({ error: 'not found' });
});

server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', () => {
  console.info(`listening ${server.address().port}`);
});
