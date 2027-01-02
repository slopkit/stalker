function decl(a, b) { return a + b; }
const expr = function (x) { return x; };
const named = function inner(x) { return x; };
const arrow = (x) => x * 2;
const arrowBlock = async (x) => { return await x; };
const single = x => x + 1;
function* gen() { yield 1; }
async function af() { return 1; }
const obj = {
  method() { return 1; },
  async am() { return 2; },
  get g() { return 3; },
  set s(v) { this._s = v; },
  *gm() { yield 1; },
  ['comp' + 1]() { return 4; },
  prop: function () { return 5; },
  arr: () => 6,
  'str-key'() { return 7; },
};
class K {
  constructor() { this.x = 1; }
  m() { return 1; }
  static sm() { return 2; }
  field = () => 3;
  get acc() { return 4; }
  async *ag() { yield 1; }
}
const tpl = `a ${[1, 2].map((n) => n * 2).join(',')} b ${(() => 7)()}`;
const re = /[/]\(/.test('(') ? (() => 1)() : 0;
const nested = () => () => () => 9;
const pick = (f) => (f ? (y) => y : (z) => z);
const ternObj = { f: (q) => q ? 1 : 2 };
module.exports.assigned = function () { return 10; };
// Arrow functions without a block, and where they end.
const chained = (list) => list
  .map((n) => n + 1)
  .filter((n) => n
    && n > 1)
const noSemicolon = (x) => x
const divided = (a, b) => a /
  b
const counted = (x) => x
++module.exports.count
const branches = (x) => x ? (y) => { return y; }
  : typeof
    x
const inArguments = [1].map((n) => n, 1), last = (o) => ({ o })
const text = (x) => `${[x].map((n) => n)}`
decl(1, 2); expr(1); named(1); arrow(1); arrowBlock(1); single(1);
[...gen()]; af();
obj.method(); obj.am(); obj.g; obj.s = 1; [...obj.gm()]; obj.comp1(); obj.prop(); obj.arr(); obj['str-key']();
const k = new K(); k.m(); K.sm(); k.field(); k.acc; k.ag().next();
nested()()(); pick(true)(1); pick(false)(1); ternObj.f(1); module.exports.assigned();
chained([1, 2]); noSemicolon(1); divided(1, 2); counted(1); branches(0); last(inArguments); text(1); branches(1)(1);
