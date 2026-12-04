// A TypeScript Bun product with no Stalker code in it. It uses the syntax that the function finder
// has to tell apart from code: types that contain arrows and braces, generics, overloads, classes.
"use strict";

type Mapper<T, U> = (value: T, index: number) => U;
interface Shape {
  area(): number;
  scale: (by: number) => Shape;
}
declare const ambient: { f(): void };
export type { Shape };
enum Mode {
  A,
  B = 2,
}

class Box<T extends object = {}> {
  constructor(private readonly value: T) {}
  unwrap(): T {
    return this.value;
  }
}

abstract class Base {
  abstract name(): string;
  describe(): string {
    return `<${this.name()}>`;
  }
}

class Greeter extends Base implements Shape {
  scale!: (by: number) => Shape;
  private n: number = 1;
  constructor(public who: string) {
    super();
  }
  name(): string {
    return "greeter";
  }
  area(): number {
    return this.n;
  }
  greet(): string {
    return `hello ${this.who}`;
  }
}

function overloaded(a: string): string;
function overloaded(a: number): number;
function overloaded(a: string | number): string | number {
  return a;
}

function identity<T>(x: T): T {
  return x;
}

function mapAll<T, U>(items: T[], fn: Mapper<T, U>): U[] {
  return items.map((item, i) => fn(item, i));
}

const twice = (n: number): number => n * 2;
const shout = async ({ text }: { text: string }, loud?: boolean): Promise<string> => (loud ? text.toUpperCase() : text);
const cast = (JSON.parse("[1]") as unknown as number[]).map((n): number => n + 1);

function neverCalled(cb: () => void): void {
  cb();
}

function handleWork(): Response {
  const box = new Box({ a: 1 });
  const g = new Greeter("bun");
  const mapped = mapAll([1, 2, 3], (v: number): number => twice(v));
  return Response.json({
    box: box.unwrap(),
    mapped,
    cast,
    overloaded: overloaded("x"),
    identity: identity<string>("id"),
    greeting: g.greet(),
    described: g.describe(),
    mode: Mode.B,
    // @ts-ignore: the counters live on globalThis only when Stalker instruments
    cov: typeof globalThis.__stalkerCov !== "undefined" ? true : undefined,
  });
}

function handleOther(): Response {
  return Response.json({ other: true });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 0),
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/work") {
      const loud = await shout({ text: "x" }, true);
      return loud === "X" ? handleWork() : new Response("bad", { status: 500 });
    }
    if (url.pathname === "/other") return handleOther();
    return Response.json({ error: "not found" }, { status: 404 });
  },
});

console.info(`listening ${server.port}`);
void neverCalled;
