// Run with Bun: prints what BunCounters makes of a TypeScript source, as JSON.
const { BunCounters } = require('../../src/bun-coverage.cjs');
const src = `"use strict";
type Fn<T> = (value: T, index: number) => T;
interface Shape { area(): number; scale: (by: number) => Shape }
declare const ambient: { f(): void };
const alias = { m(): { a: number } { return { a: 1 }; } };
class Box<T extends object = {}> {
  constructor(private readonly v: T) {}
  unwrap(): T { return this.v; }
  handler = (n: number): number => n + 1;
}
function overloaded(a: string): string;
function overloaded(a: number): number;
function overloaded(a: string | number): string | number { return a; }
const typed: (x: number) => number = (x) => x * 2;
const cast = (JSON.parse('[1]') as unknown as number[]).map((n): number => n + 1);
function withType<T>(items: T[], cb: (item: T) => boolean = (i) => !!i): T[] { return items.filter(cb); }
const tpl = \`a \${[1].map((q) => q + 1).join(',')} b\`;
const gen = <T,>(x: T) => x;
const re = /[/(]/.test('(') ? 1 : 2;
`;
const c = new BunCounters({});
const text = c.instrument('/virtual/x.ts', src, 'ts');
console.log(JSON.stringify({ ok: text !== null, fns: c._fns.map((f) => `${f.name}@${f.line}:${f.column}-${f.endLine}:${f.endColumn}`), lines: text === null ? 0 : text.split('\n').length, srcLines: src.split('\n').length }));
