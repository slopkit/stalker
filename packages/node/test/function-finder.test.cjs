'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findFunctions } = require('../src/function-finder.cjs');
const { hasBun } = require('./helpers.cjs');

function lineColumn(src, offset) {
  const before = src.slice(0, offset);
  const line = before.split('\n').length;
  return `${line}:${offset - (before.lastIndexOf('\n') + 1) + 1}`;
}

test('the finder reports the same function starts as V8 precise coverage', { skip: typeof Bun !== 'undefined' && 'needs V8 (Node)' }, () => {
  // Runs in this process under Node: load the fixture with coverage on and compare.
  const inspector = require('node:inspector');
  const fs = require('node:fs');
  const file = path.join(__dirname, 'fixtures/all-forms.cjs');
  const src = fs.readFileSync(file, 'utf8');
  const session = new inspector.Session();
  session.connect();
  let result;
  session.post('Profiler.enable');
  session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
  require(file);
  session.post('Profiler.takePreciseCoverage', (err, res) => {
    result = res;
  });
  session.disconnect();
  const script = result.result.find((s) => s.url.endsWith('all-forms.cjs'));
  // V8 also lists the wrapper function and a synthetic initializer for class fields.
  const v8 = new Map(
    script.functions
      .slice(1)
      .filter((f) => f.functionName !== '<instance_members_initializer>')
      .map((f) => [lineColumn(src, f.ranges[0].startOffset), f.functionName]),
  );
  const found = findFunctions(src, {});
  assert.ok(found.ok);
  const ours = new Map(found.functions.map((f) => [lineColumn(src, f.start), f.name]));
  assert.deepEqual([...ours.keys()].sort(), [...v8.keys()].sort());
  for (const [position, name] of ours) {
    if (name === '(anonymous)' || name === '[computed]') continue; // V8 infers names the finder does not
    assert.equal(name, v8.get(position), `name at ${position}`);
  }
});

test('an insertion goes after the opening brace and the directives; an arrow without a block gets a prefix', () => {
  const src = '"use strict";\nfunction a() {\n  "use strict";\n  return 1;\n}\nconst b = (x) => x + 1;\nconst c = (x) => {\n  return x;\n};\n';
  const { ok, functions } = findFunctions(src, {});
  assert.ok(ok);
  assert.deepEqual(functions.map((f) => [f.name, f.mode]), [['a', 'stmt'], ['b', 'expr'], ['c', 'stmt']]);
  assert.ok(src.slice(0, functions[0].at).endsWith('  "use strict";'), 'after the directive');
  assert.ok(src.slice(functions[1].at).startsWith('x + 1;'), 'before the expression');
  assert.ok(src.slice(0, functions[2].at).endsWith('const c = (x) => {'), 'right after the brace');
});

test('a source the finder cannot read is not claimed', () => {
  assert.equal(findFunctions('const s = "unterminated;\n', {}).ok, false);
  assert.equal(findFunctions('function f() {', {}).ok, false);
});

test('JSX: only the expressions inside an element are read, and a type is not taken for an element', () => {
  const names = (src, typescript = false) => {
    const found = findFunctions(src, { jsx: true, typescript });
    assert.ok(found.ok, src);
    return found.functions.map((f) => f.name);
  };
  // text and attributes with quotes, braces of strings, slashes, `>` and `=>`
  assert.deepEqual(names(`const A = () => <p title="it's {" b='"'>don't "stop" // no /* no */ a => b {x}</p>;`), ['A']);
  assert.deepEqual(names('const B = () => <><i/>{/* } */}{list.map((x) => <b key={x}>{() => x}</b>)}</>;'), ['B', '(anonymous)', '(anonymous)']);
  assert.deepEqual(names('const C = <Form.Field onSubmit={() => go()} {...rest(function r() {})} data-x={`${(() => 1)()}`} />;'), ['onSubmit', 'r', '(anonymous)']);
  assert.deepEqual(names('function D() { return a < b ? 1 : c > d }\nfunction E() { return <a>{`${1}`}</a> }'), ['D', 'E']);
  assert.deepEqual(names('export default <A b=<C d={() => 1}/>>{() => 2}</A>'), ['d', '(anonymous)']);
  // TypeScript
  assert.deepEqual(names('type F = <T>(x: T) => T;\nconst g = (x: number) => <p>{x}</p>;', true), ['g']);
  assert.deepEqual(names('const g = <T,>(x: T) => x;\nconst h = <T extends object>(x: T) => <L<T> of={x}/>;', true), ['g', 'h']);
  assert.equal(findFunctions('const a = <p>{x}</q>;\nfunction f() {', { jsx: true }).ok, false);
});

if (hasBun()) {
  test('bun: TypeScript types that look like functions are not instrumented, and no line is added', () => {
    const run = spawnSync('bun', [path.join(__dirname, 'fixtures/instrument-ts.cjs')], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.lines, out.srcLines, 'line numbers of the source are kept');
    assert.deepEqual(out.fns, [
      'm@5:17',
      'Box@7:3',
      'unwrap@8:3',
      'handler@9:13',
      'overloaded@13:1',
      'typed@14:38',
      '(anonymous)@15:61',
      'cb@16:61',
      'withType@16:1',
      '(anonymous)@17:26',
      'gen@18:13',
    ]);
  });
}
