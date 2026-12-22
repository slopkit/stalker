import { fromSetup } from "./setup.ts";

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 0),
  fetch: () => Response.json({ from: fromSetup() }),
});

console.info(`listening ${server.port}`);
