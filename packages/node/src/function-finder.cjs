'use strict';

// A small, dependency-free finder of function bodies in JavaScript and TypeScript source.
//
// Bun (JavaScriptCore) has no per-function precise coverage that Stalker can read back, so the
// Bun path counts function entries itself: it inserts one counter bump at the start of every
// function body (`bun-coverage.cjs`). This module finds where. It never reformats: an insertion
// adds text to a line and never a newline, so every line number in the file, in a stack trace and
// in a Function Coverage record stays the line of the original source.
//
// It is a lexer plus a structural walk, not a full parser. TypeScript is handled only as far as
// needed to not mistake a type for code (annotations, `as`, `type`, `interface`, generics). The
// caller must check the result: `bun-coverage.cjs` transpiles the instrumented text and keeps only
// the counters that survive, and falls back to per-file data when the text no longer parses.
//
// JSX: an element becomes one template-like token run. `<a b={x}>{y}</a>` is read the way
// `${x}${y}` is, so the walk sees only the expressions inside it.

const CONTROL = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'typeof', 'void', 'delete', 'new', 'in', 'of',
  'instanceof', 'await', 'yield', 'case', 'else', 'do', 'throw', 'extends', 'import', 'super', 'using', 'as',
  'satisfies', 'is', 'keyof', 'asserts', 'infer', 'function',
]);
// After these keywords a `/` starts a regular expression.
const REGEX_AFTER_WORD = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);
const OPEN = new Set(['(', '[', '{']);
const CLOSE = { ')': '(', ']': '[', '}': '{' };

const isIdStart = (c) => /[\p{ID_Start}$_]/u.test(c) || c === '\\';
const isIdPart = (c) => /[\p{ID_Continue}$‌‍]/u.test(c);

// After these keywords a `<` can start a JSX element.
const JSX_AFTER_WORD = new Set([...REGEX_AFTER_WORD, 'default']);
// A word that an operand follows, so an expression does not end on it, even at the end of a line.
const OPERAND_AFTER_WORD = new Set([
  'typeof', 'instanceof', 'in', 'new', 'delete', 'void', 'await', 'yield', 'async', 'function', 'class', 'extends',
]);
// What goes on with an expression when it starts a line. `++` and `--` do not, and are two tokens here.
const GOES_ON = new Set(['.', '?.', '(', '[', '?', '=>', ...'=*/%&|^<>+-', '&&', '||', '??']);
// How many times a `<` may turn out not to be JSX before the file is given up on.
const MAX_JSX_RETRIES = 500;

/**
 * Scans one JSX element, up to its end or the next `{` expression. `frames` holds the open
 * elements ({name, inTag}); an empty one starts at the `<` at `from`. `frames` is updated.
 * @returns {{end: number, done: boolean, attr?: string} | null} `attr` is the attribute the
 *   expression is the value of; null when the text is not JSX.
 */
function scanJsx(src, from, frames) {
  const n = src.length;
  let i = from;
  const blank = () => {
    for (;;) {
      while (i < n && /\s/.test(src[i])) i++;
      if (src.startsWith('//', i)) while (i < n && src[i] !== '\n') i++;
      else if (src.startsWith('/*', i)) {
        const end = src.indexOf('*/', i + 2);
        i = end < 0 ? n : end + 2;
      } else return;
    }
  };
  const name = () => {
    const s = i;
    while (i < n && (isIdPart(src[i]) || src[i] === '-' || src[i] === ':' || src[i] === '.')) i++;
    return src.slice(s, i);
  };
  // Reads `<name` or `<` of a fragment, with type arguments.
  const open = () => {
    i++;
    blank();
    const tag = name();
    if (tag === '' && src[i] !== '>') return false;
    if (src[i] === '<') {
      let depth = 0;
      for (; i < n; i++) {
        if (src[i] === '<') depth++;
        else if (src[i] === '>' && src[i - 1] !== '=' && --depth === 0) break;
      }
      i++;
    }
    frames.push({ name: tag, inTag: true });
    return true;
  };
  if (frames.length === 0 && !open()) return null;
  let attr;
  while (i < n) {
    const top = frames[frames.length - 1];
    if (top.inTag) {
      blank();
      const c = src[i];
      if (c === '>') {
        i++;
        top.inTag = false;
      } else if (c === '/') {
        i++;
        blank();
        if (src[i] !== '>') return null;
        i++;
        frames.pop();
        if (frames.length === 0) return { end: i, done: true };
      } else if (c === '{') {
        return { end: i + 1, done: false, attr };
      } else {
        attr = name();
        if (attr === '') return null;
        blank();
        if (src[i] !== '=') {
          attr = undefined;
          continue;
        }
        i++;
        blank();
        if (src[i] === '"' || src[i] === "'") {
          const end = src.indexOf(src[i], i + 1);
          if (end < 0) return null;
          i = end + 1;
        } else if (src[i] === '<') {
          if (!open()) return null;
        } else if (src[i] !== '{') return null;
        else return { end: i + 1, done: false, attr };
        attr = undefined;
      }
      continue;
    }
    // children
    while (i < n && src[i] !== '<' && src[i] !== '{') i++;
    if (i >= n) return null;
    if (src[i] === '{') return { end: i + 1, done: false };
    const start = i;
    i++;
    blank();
    if (src[i] !== '/') {
      i = start;
      if (!open()) return null;
      continue;
    }
    i++;
    blank();
    if (name() !== top.name) return null;
    blank();
    if (src[i] !== '>') return null;
    i++;
    frames.pop();
    if (frames.length === 0) return { end: i, done: true };
  }
  return null;
}

/**
 * Splits source into tokens: {t, v, s, e, nl}. `t` is one of
 * id, num, str, re, tpl (a template without substitutions), tplHead, tplMid, tplTail, p.
 * With `jsx`, an element is a tpl, or a tplHead...tplTail run whose substitutions are its `{}`
 * expressions. Returns null when the text cannot be tokenized consistently.
 */
function tokenize(src, { jsx = false } = {}) {
  // Whether a `<` starts an element or a type (`type F = <T>(x: T) => T`) shows only later, when
  // the element does not end. So each open element is an attempt that can be taken back: the
  // lexer returns the offset of the innermost one that failed, and the text is read again with
  // that `<` as a plain token.
  const plain = new Set();
  for (let round = 0; round <= MAX_JSX_RETRIES; round++) {
    const { tokens, failed } = lex(src, jsx, plain);
    if (tokens) return tokens;
    if (failed === undefined) return null;
    plain.add(failed);
  }
  return null;
}

function lex(src, jsx, plain) {
  const elements = []; // the JSX elements being read: {s, frames}
  const tokens = [];
  const braces = []; // 'b' for a plain brace, 't' for a template substitution, 'j' for a JSX expression
  const n = src.length;
  let i = 0;
  let nl = false;
  if (src.startsWith('#!')) while (i < n && src[i] !== '\n') i++;

  const fail = () => ({ tokens: null, failed: elements.length ? elements[elements.length - 1].s : undefined });
  const push = (t, v, s, e, attr) => {
    tokens.push(attr === undefined ? { t, v, s, e, nl } : { t, v, s, e, nl, attr });
    nl = false;
  };

  const regexAllowed = () => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    switch (prev.t) {
      case 'p':
        return !(prev.v === ')' || prev.v === ']' || prev.v === '}');
      case 'id':
        return REGEX_AFTER_WORD.has(prev.v);
      case 'tplHead':
      case 'tplMid':
        return true;
      default:
        return false;
    }
  };

  // Scans template characters from `from` (just after a backtick or the closing brace of a
  // substitution). Returns {end, tail}: tail is true when the template ended.
  const scanTemplate = (from) => {
    let j = from;
    while (j < n) {
      const c = src[j];
      if (c === '\\') j += 2;
      else if (c === '`') return { end: j + 1, tail: true };
      else if (c === '$' && src[j + 1] === '{') return { end: j + 2, tail: false };
      else j++;
    }
    return null;
  };

  const jsxAllowed = () => {
    const prev = tokens[tokens.length - 1];
    return prev && prev.t === 'id' ? JSX_AFTER_WORD.has(prev.v) : regexAllowed();
  };
  // `<T,>` and `<T extends U>` are type parameters of an arrow function, as in TypeScript's own rule.
  const typeParameters = (at) => /^<\s*(const\s+)?[\w$]+\s*(,|extends\s+[^=>/\s])/.test(src.slice(at, at + 200));

  // Reads on in the innermost element. False when it is not one after all.
  const element = (first, s, from) => {
    const r = scanJsx(src, from, elements[elements.length - 1].frames);
    if (!r) return false;
    i = r.end;
    if (r.done) {
      elements.pop();
      push(first ? 'tpl' : 'tplTail', '`', s, i);
    } else {
      braces.push('j');
      push(first ? 'tplHead' : 'tplMid', '${', s, i, r.attr);
    }
    return true;
  };

  while (i < n) {
    const c = src[i];
    if (c === '\n' || c === '\r' || c === ' ' || c === ' ') {
      nl = true;
      i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\v' || c === '\f' || c === ' ' || c === '﻿') {
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) return fail();
      if (/[\n\r]/.test(src.slice(i, end))) nl = true;
      i = end + 2;
      continue;
    }
    const s = i;
    if (c === '"' || c === "'") {
      i++;
      while (i < n && src[i] !== c) {
        if (src[i] === '\\') i++;
        else if (src[i] === '\n') return fail();
        i++;
      }
      if (i >= n) return fail();
      i++;
      push('str', src.slice(s, i), s, i);
      continue;
    }
    if (c === '`') {
      const r = scanTemplate(i + 1);
      if (!r) return fail();
      i = r.end;
      if (r.tail) push('tpl', '`', s, i);
      else {
        braces.push('t');
        push('tplHead', '${', s, i);
      }
      continue;
    }
    if (c === '/' && regexAllowed()) {
      i++;
      let inClass = false;
      while (i < n) {
        const d = src[i];
        if (d === '\n') return fail();
        if (d === '\\') i++;
        else if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) break;
        i++;
      }
      if (i >= n) return fail();
      i++;
      while (i < n && isIdPart(src[i])) i++;
      push('re', '/', s, i);
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      i++;
      while (i < n && (/[0-9a-zA-Z_.]/.test(src[i]) || ((src[i] === '+' || src[i] === '-') && /[eE]/.test(src[i - 1])))) i++;
      push('num', src.slice(s, i), s, i);
      continue;
    }
    if (isIdStart(c) || c === '#') {
      i++;
      while (i < n && (isIdPart(src[i]) || src[i] === '\\')) i++;
      push('id', src.slice(s, i), s, i);
      continue;
    }
    if (jsx && c === '<' && !plain.has(i) && jsxAllowed() && !typeParameters(i)) {
      elements.push({ s, frames: [] });
      if (!element(true, s, i)) return fail();
      continue;
    }
    // Punctuators. Only the ones the walk needs are joined.
    const two = src.slice(i, i + 2);
    const three = src.slice(i, i + 3);
    if (three === '...') {
      i += 3;
      push('p', '...', s, i);
    } else if (two === '=>') {
      i += 2;
      push('p', '=>', s, i);
    } else if (two === '?.' && !/[0-9]/.test(src[i + 2] ?? '')) {
      i += 2;
      push('p', '?.', s, i);
    } else if (two === '??' || two === '&&' || two === '||') {
      i += 2;
      push('p', two, s, i);
    } else if (c === '}' && braces[braces.length - 1] === 'j') {
      braces.pop();
      if (!element(false, s, i + 1)) return fail();
    } else if (c === '}' && braces[braces.length - 1] === 't') {
      braces.pop();
      const r = scanTemplate(i + 1);
      if (!r) return fail();
      i = r.end;
      if (r.tail) push('tplTail', '`', s, i);
      else {
        braces.push('t');
        push('tplMid', '${', s, i);
      }
    } else {
      if (c === '{') braces.push('b');
      else if (c === '}') {
        if (braces.pop() !== 'b') return fail();
      }
      // `==`, `<=`, `+=` and friends: one token, so that `=` alone means assignment.
      if ('=!<>+-*/%&|^'.includes(c) && src[i + 1] === '=' && src[i + 2] !== '>') {
        i += src[i + 2] === '=' && (c === '=' || c === '!') ? 3 : 2;
        push('p', src.slice(s, i), s, i);
      } else {
        i++;
        push('p', c, s, i);
      }
    }
  }
  return braces.length === 0 ? { tokens } : fail();
}

/** Pairs brackets. match[i] is the index of the partner of the bracket at i, else -1. */
function pairBrackets(tokens) {
  const match = new Array(tokens.length).fill(-1);
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.t === 'tplHead' || (tk.t === 'p' && OPEN.has(tk.v))) stack.push(i);
    else if (tk.t === 'tplTail' || (tk.t === 'p' && CLOSE[tk.v])) {
      const open = stack.pop();
      if (open === undefined) return null;
      const want = tk.t === 'tplTail' ? 'tplHead' : CLOSE[tk.v];
      const o = tokens[open];
      if ((o.t === 'tplHead' ? 'tplHead' : o.v) !== want) return null;
      match[open] = i;
      match[i] = open;
    }
  }
  return stack.length === 0 ? match : null;
}

class Finder {
  constructor(src, { typescript, jsx }) {
    this.src = src;
    this.ts = typescript;
    this.tokens = tokenize(src, { jsx });
    this.match = this.tokens ? pairBrackets(this.tokens) : null;
    this.functions = [];
    this.angleOpen = new Map(); // index of a closing `>` -> index of its `<`
    this.arrows = new Map(); // index of a `(` that holds the parameters of an arrow function -> index of its `=>`
    this.assigned = new Map(); // index of an `=` after a type annotation -> the name that was annotated
  }

  get ok() {
    return this.tokens !== null && this.match !== null;
  }

  isP(i, v) {
    const t = this.tokens[i];
    return !!t && t.t === 'p' && t.v === v;
  }

  isId(i, v) {
    const t = this.tokens[i];
    return !!t && t.t === 'id' && (v === undefined || t.v === v);
  }

  /** Whether token i begins a statement (or a declaration after `export`/`declare`). */
  atStatementStart(i) {
    const prev = this.tokens[i - 1];
    if (!prev || this.tokens[i].nl) return true;
    if (prev.t === 'p') return prev.v === ';' || prev.v === '{' || prev.v === '}';
    return prev.t === 'id' && (prev.v === 'export' || prev.v === 'declare' || prev.v === 'default');
  }

  /** Index after a `<...>` group that holds type arguments or parameters, or -1. */
  skipAngle(i, followers) {
    if (!this.isP(i, '<')) return -1;
    let depth = 0;
    for (let j = i; j < this.tokens.length; j++) {
      const tk = this.tokens[j];
      if (tk.t === 'tplHead' || (tk.t === 'p' && OPEN.has(tk.v))) {
        j = this.match[j];
        continue;
      }
      if (tk.t === 'p') {
        if (tk.v === '<') depth++;
        else if (tk.v === '>') {
          depth--;
          if (depth === 0) {
            if (followers) {
              const nx = this.tokens[j + 1];
              const ok = nx && ((nx.t === 'p' && followers.includes(nx.v)) || (nx.t === 'tpl' && followers.includes('`')) || (nx.t === 'tplHead' && followers.includes('`')));
              if (!ok) return -1;
            }
            this.angleOpen.set(j, i);
            return j + 1;
          }
        } else if (!',.|&:?=>-'.includes(tk.v) && tk.v !== '=>' && tk.v !== '...') return -1;
      } else if (tk.t === 're') return -1;
    }
    return -1;
  }

  /** Index after the type that starts at i. */
  skipType(i) {
    const T = this.tokens;
    if (this.isP(i, '|') || this.isP(i, '&')) i++;
    for (;;) {
      const tk = T[i];
      if (!tk) return i;
      // prefix operators
      while (T[i] && T[i].t === 'id' && ['keyof', 'typeof', 'readonly', 'unique', 'infer', 'asserts', 'abstract'].includes(T[i].v) && T[i + 1] && !this.isP(i + 1, ',') && !this.isP(i + 1, ')')) i++;
      if (this.isP(i, '...') || this.isP(i, '-')) i++;
      if (this.isId(i, 'new')) i++;
      const cur = T[i];
      if (!cur) return i;
      if (cur.t === 'p' && cur.v === '<') {
        const e = this.skipAngle(i);
        if (e < 0) return i;
        i = e;
      }
      const o = T[i];
      if (!o) return i;
      if (o.t === 'p' && o.v === '(') {
        i = this.match[i] + 1;
        if (this.isP(i, '=>')) {
          i++; // a function type: its return type is the next operand
          continue;
        }
      } else if (o.t === 'p' && (o.v === '[' || o.v === '{')) {
        i = this.match[i] + 1;
      } else if (o.t === 'tplHead') {
        i = this.match[i] + 1;
      } else if (o.t === 'str' || o.t === 'num' || o.t === 'tpl') {
        i++;
      } else if (o.t === 'id') {
        i++;
        if (o.v === 'import' && this.isP(i, '(')) i = this.match[i] + 1;
        while (this.isP(i, '.') && T[i + 1] && T[i + 1].t === 'id') i += 2;
        if (this.isP(i, '<') && !T[i].nl) {
          const e = this.skipAngle(i);
          if (e >= 0) i = e;
        }
      } else {
        return i;
      }
      while (this.isP(i, '[') && !T[i].nl) i = this.match[i] + 1;
      const next = T[i];
      if (!next) return i;
      if (next.t === 'p' && (next.v === '|' || next.v === '&')) {
        i++;
        continue;
      }
      if (next.t === 'id' && next.v === 'is' && !next.nl) {
        i++;
        continue;
      }
      if (next.t === 'id' && next.v === 'extends' && !next.nl) {
        // a conditional type: T extends U ? A : B
        const rhs = this.skipType(i + 1);
        if (this.isP(rhs, '?')) {
          const a = this.skipType(rhs + 1);
          if (this.isP(a, ':')) return this.skipType(a + 1);
        }
        return i;
      }
      return i;
    }
  }

  /**
   * Skips the type annotation whose `:` is at colon, and remembers what it annotated, so that a
   * function assigned right after it (`const f: Fn = () => 1`) is named f.
   */
  skipAnnotation(colon) {
    const end = this.skipType(colon + 1);
    let k = colon - 1;
    if (this.isP(k, '?') || this.isP(k, '!')) k--;
    if (this.isP(end, '=') && this.tokens[k] && this.tokens[k].t === 'id') this.assigned.set(end, this.tokens[k].v);
    return end;
  }

  /** The text to show for a function that has no name of its own, from what it is assigned to. */
  inferName(headIndex) {
    const T = this.tokens;
    const p = T[headIndex - 1];
    if (p && p.attr) return p.attr; // <a onClick={() => ...}>
    if (p && p.t === 'p' && p.v === '=' && this.assigned.has(headIndex - 1)) return this.assigned.get(headIndex - 1);
    if (p && p.t === 'p' && (p.v === '=' || p.v === ':')) {
      const k = T[headIndex - 2];
      if (k && (k.t === 'id' || k.t === 'str')) {
        if (p.v === '=') {
          // a.b.c = function () {}
          const parts = [k.v];
          let j = headIndex - 3;
          while (T[j] && T[j].t === 'p' && T[j].v === '.' && T[j - 1] && T[j - 1].t === 'id') {
            parts.unshift(T[j - 1].v);
            j -= 2;
          }
          return parts.join('.');
        }
        // a property of an object literal, not the `:` of a conditional
        const before = T[headIndex - 3];
        if (before && before.t === 'p' && (before.v === '{' || before.v === ',')) return k.t === 'str' ? k.v.slice(1, -1) : k.v;
      }
    }
    return '(anonymous)';
  }

  add(fn) {
    this.functions.push(fn);
  }

  /** Where the first statement of a block body may go: after its leading directives. */
  bodyInsertAt(open) {
    const T = this.tokens;
    let i = open + 1;
    let at = T[open].e;
    while (T[i] && T[i].t === 'str') {
      const after = T[i + 1];
      if (after && after.t === 'p' && after.v === ';') {
        at = after.e;
        i += 2;
      } else if (after && (after.nl || (after.t === 'p' && after.v === '}'))) {
        at = T[i].e;
        i += 1;
      } else break;
    }
    return at;
  }

  /** Registers a function whose body is the `{` at index open. */
  addBlock(name, headIndex, open, kind) {
    this.add({ kind, name, start: this.tokens[headIndex].s, end: this.tokens[this.match[open]].e, at: this.bodyInsertAt(open), mode: 'stmt' });
  }

  /** Registers an arrow function whose `=>` is at arrowIdx. */
  addArrow(headIndex, arrowIdx) {
    const body = this.tokens[arrowIdx + 1];
    if (!body) return;
    const name = this.inferName(headIndex);
    if (this.isP(arrowIdx + 1, '{')) {
      this.addBlock(name, headIndex, arrowIdx + 1, 'arrow');
    } else {
      // Where it ends is found after the walk, which tells type arguments from comparisons.
      this.add({ kind: 'arrow', name, start: this.tokens[headIndex].s, body: arrowIdx + 1, at: body.s, mode: 'expr' });
    }
  }

  /** The offset where the expression that starts at token i ends, or undefined when that is unclear. */
  expressionEnd(i, angles) {
    const T = this.tokens;
    const from = i;
    let conditions = 0;
    for (;;) {
      const tk = T[i];
      if (!tk) return T[i - 1].e;
      if (tk.t === 'tplMid' || tk.t === 'tplTail') return T[i - 1].e;
      if (tk.t === 'p' && (CLOSE[tk.v] || tk.v === ',' || tk.v === ';')) return i === from ? undefined : T[i - 1].e;
      if (i > from && tk.nl && !this.wantsOperand(i - 1)) {
        const goesOn =
          tk.t === 'p'
            ? (GOES_ON.has(tk.v) || (tk.v === ':' && conditions > 0) || /^[^!]=/.test(tk.v) || /^[!=]==?$/.test(tk.v)) &&
              !((tk.v === '+' || tk.v === '-') && this.isP(i + 1, tk.v) && T[i + 1].s === tk.e)
            : tk.t === 'tpl' || tk.t === 'tplHead' || tk.v === 'in' || tk.v === 'instanceof';
        if (!goesOn) return T[i - 1].e;
      }
      if (tk.t === 'p' && tk.v === ':') {
        if (conditions === 0) return T[i - 1].e; // of the conditional that the arrow function is in
        conditions--;
      } else if (tk.t === 'p' && tk.v === '?') conditions++;

      if (tk.t === 'p' && tk.v === '=>') {
        // A block ends an arrow function. Only the other side of a conditional can follow it.
        if (this.isP(i + 1, '{')) {
          i = this.match[i + 1] + 1;
          if (conditions === 0 || !this.isP(i, ':')) return T[i - 1].e;
        } else i++;
      } else if (this.arrows.has(i)) i = this.arrows.get(i);
      else if (tk.t === 'tplHead' || (tk.t === 'p' && OPEN.has(tk.v))) i = this.match[i] + 1;
      else if (angles.has(i)) i = angles.get(i) + 1;
      else if (this.ts && i > from && !tk.nl && (this.isId(i, 'as') || this.isId(i, 'satisfies')) && !this.wantsOperand(i - 1)) i = this.skipType(i + 1);
      else i++;
    }
  }

  /** Whether an expression cannot end with token i. */
  wantsOperand(i) {
    const tk = this.tokens[i];
    if (tk.t === 'id') {
      const before = this.tokens[i - 1];
      return OPERAND_AFTER_WORD.has(tk.v) && !(before && before.t === 'p' && (before.v === '.' || before.v === '?.'));
    }
    if (tk.t !== 'p' || CLOSE[tk.v] || this.angleOpen.has(i)) return false;
    // `x++` and, in TypeScript, `x!`
    if ((tk.v === '+' || tk.v === '-') && this.isP(i - 1, tk.v) && this.tokens[i - 1].e === tk.s) return this.wantsOperand(i - 2);
    if (tk.v === '!' && this.ts && this.tokens[i - 1] && this.tokens[i - 1].e === tk.s) return this.wantsOperand(i - 1);
    return true;
  }

  /** The index where an arrow function that has parens starts: `async`, generics, then `(`. */
  arrowHead(openParen) {
    let h = openParen;
    if (this.tokens[h - 1] && this.tokens[h - 1].t === 'p' && this.tokens[h - 1].v === '>' && this.angleOpen.has(h - 1)) h = this.angleOpen.get(h - 1);
    if (this.isId(h - 1, 'async') && !this.tokens[h].nl) h -= 1;
    return h;
  }

  run() {
    this.walk(0, this.tokens.length, {});
    const angles = new Map([...this.angleOpen].map(([close, open]) => [open, close]));
    for (const fn of this.functions) if (fn.body !== undefined) fn.end = this.expressionEnd(fn.body, angles);
    return this.functions;
  }

  walk(from, to, opts) {
    let i = from;
    let ternary = 0;
    while (i < to) {
      const tk = this.tokens[i];
      if (opts.members || opts.params) {
        if (tk.t === 'p' && tk.v === '?' && !this.isP(i + 1, ':')) ternary++;
        else if (tk.t === 'p' && tk.v === ':') {
          if (ternary > 0) ternary--;
          else if (this.ts) {
            i = this.skipAnnotation(i);
            continue;
          }
        }
      }
      i = this.step(i, to, opts);
    }
  }

  /** Handles the token or group at i. Returns the index to continue at. */
  step(i, to, opts) {
    const T = this.tokens;
    const tk = T[i];
    const prev = T[i - 1];

    if (tk.t === 'tplHead') {
      const c = this.match[i];
      this.walk(i + 1, c, {});
      return c + 1;
    }

    if (tk.t === 'p') {
      if (tk.v === '(') return this.paren(i, to, opts);
      if (tk.v === '[') {
        const c = this.match[i];
        this.walk(i + 1, c, {});
        return c + 1;
      }
      if (tk.v === '{') {
        const c = this.match[i];
        this.walk(i + 1, c, {});
        return c + 1;
      }
      if (tk.v === '<' && this.ts) {
        // generic call or generic arrow head: skip the type arguments
        const e = this.skipAngle(i, ['(', '`', '.']);
        if (e >= 0) return e;
      }
      if (tk.v === '=>') {
        // an arrow whose parameter has no parens: `x => ...`
        if (prev && prev.t === 'id') {
          const h = this.isId(i - 2, 'async') && !prev.nl ? i - 2 : i - 1;
          this.addArrow(h, i);
        }
        return i + 1;
      }
      return i + 1;
    }

    if (tk.t !== 'id') return i + 1;
    if (prev && prev.t === 'p' && (prev.v === '.' || prev.v === '?.') ) return i + 1;

    switch (tk.v) {
      case 'function':
        return this.functionKeyword(i);
      case 'class':
        return this.classDecl(i);
      case 'interface':
        if (this.ts && T[i + 1] && T[i + 1].t === 'id' && this.atStatementStart(i)) {
          let j = i + 2;
          while (j < T.length && !this.isP(j, '{')) j++;
          return j < T.length ? this.match[j] + 1 : j;
        }
        return i + 1;
      case 'type':
        if (this.ts && T[i + 1] && T[i + 1].t === 'id' && !CONTROL.has(T[i + 1].v) && this.atStatementStart(i)) {
          let j = i + 2;
          if (this.isP(j, '<')) {
            const e = this.skipAngle(j);
            if (e >= 0) j = e;
          }
          if (this.isP(j, '=')) return this.skipType(j + 1);
        }
        return i + 1;
      case 'declare':
        if (this.ts && this.atStatementStart(i) && T[i + 1] && T[i + 1].t === 'id') {
          let j = i + 1;
          while (j < T.length && !this.isP(j, ';') && !this.isP(j, '{') && !(T[j].nl && j > i + 1)) j++;
          if (this.isP(j, '{')) return this.match[j] + 1;
          return j;
        }
        return i + 1;
      case 'as':
      case 'satisfies':
        if (this.ts && prev && !tk.nl && (prev.t === 'id' || prev.t === 'num' || prev.t === 'str' || prev.t === 'tpl' || (prev.t === 'p' && (prev.v === ')' || prev.v === ']' || prev.v === '}' || prev.v === '!' || prev.v === '>')))) {
          return this.skipType(i + 1);
        }
        return i + 1;
      case 'const':
      case 'let':
      case 'var':
        return this.declaration(i);
      default:
        return i + 1;
    }
  }

  /** `const x: T = ...`: skips the annotation of the first declarator. */
  declaration(i) {
    const T = this.tokens;
    let j = i + 1;
    if (!this.ts || !T[j]) return i + 1;
    if (this.isP(j, '{') || this.isP(j, '[')) {
      const c = this.match[j];
      this.walk(j + 1, c, {});
      j = c + 1;
    } else if (T[j].t === 'id') j++;
    else return i + 1;
    if (this.isP(j, '!')) j++;
    if (this.isP(j, ':')) return this.skipAnnotation(j);
    return j;
  }

  functionKeyword(i) {
    const T = this.tokens;
    let j = i + 1;
    if (this.isP(j, '*')) j++;
    let name = null;
    if (T[j] && T[j].t === 'id') {
      name = T[j].v;
      j++;
    }
    if (this.isP(j, '<')) {
      const e = this.skipAngle(j);
      if (e < 0) return i + 1;
      j = e;
    }
    if (!this.isP(j, '(')) return i + 1;
    const c = this.match[j];
    this.walk(j + 1, c, { params: true });
    let k = c + 1;
    if (this.isP(k, ':') && this.ts) k = this.skipType(k + 1);
    if (!this.isP(k, '{')) return k; // an overload or declaration: no body
    const head = this.isId(i - 1, 'async') && !T[i].nl ? i - 1 : i;
    this.addBlock(name ?? this.inferName(head), head, k, 'function');
    this.walk(k + 1, this.match[k], {});
    return this.match[k] + 1;
  }

  /** `class A<T> extends B implements C { ... }` */
  classDecl(i) {
    const T = this.tokens;
    const first = T[i + 1];
    if (!first || !(first.t === 'id' || (first.t === 'p' && first.v === '{'))) return i + 1;
    let j = i + 1;
    while (j < T.length && !this.isP(j, '{')) {
      const tk = T[j];
      if (tk.t === 'tplHead' || (tk.t === 'p' && (tk.v === '(' || tk.v === '['))) {
        this.walk(j + 1, this.match[j], {});
        j = this.match[j] + 1;
      } else if (tk.t === 'p' && tk.v === '<') {
        const e = this.skipAngle(j);
        j = e >= 0 ? e : j + 1;
      } else if (tk.t === 'id' && tk.v === 'implements') {
        j++;
        for (;;) {
          j = this.skipType(j);
          if (this.isP(j, ',')) j++;
          else break;
        }
      } else if (tk.t === 'p' && (tk.v === ';' || tk.v === ')' || tk.v === '}')) {
        return i + 1; // not a class heading after all (`.class`, a property named class)
      } else j++;
    }
    if (j >= T.length) return i + 1;
    const named = T[i + 1].t === 'id' && T[i + 1].v !== 'extends' && T[i + 1].v !== 'implements' ? T[i + 1].v : null;
    this.walk(j + 1, this.match[j], { members: true, className: named ?? this.inferName(i) });
    return this.match[j] + 1;
  }

  /**
   * A `(` group: arrow parameters, method parameters, or an ordinary group of arguments or an
   * expression.
   */
  paren(i, to, opts) {
    const T = this.tokens;
    const c = this.match[i];
    const after = c + 1;
    // the token before the `(`, looking through type arguments
    let prevIdx = i - 1;
    if (this.isP(prevIdx, '>') && this.angleOpen.has(prevIdx)) prevIdx = this.angleOpen.get(prevIdx) - 1;
    const prev = T[prevIdx];

    let arrowIdx = -1;
    let bodyIdx = -1;
    if (this.isP(after, '=>')) arrowIdx = after;
    else if (this.isP(after, ':') && this.ts) {
      const e = this.skipType(after + 1);
      if (this.isP(e, '=>') && !(prevIdx === i - 1 && prev && prev.t === 'p' && prev.v === '?')) arrowIdx = e;
      else if (this.isP(e, '{')) bodyIdx = e;
    } else if (this.isP(after, '{')) bodyIdx = after;

    if (arrowIdx >= 0) {
      this.walk(i + 1, c, { params: true });
      this.arrows.set(i, arrowIdx);
      this.addArrow(this.arrowHead(i), arrowIdx);
      return arrowIdx + 1;
    }

    if (bodyIdx >= 0 && prev) {
      let method = null;
      if (prev.t === 'id' && !CONTROL.has(prev.v)) method = { name: prev.v, at: prevIdx };
      else if (prev.t === 'str' || prev.t === 'num') method = { name: prev.t === 'str' ? prev.v.slice(1, -1) : prev.v, at: prevIdx };
      else if (prev.t === 'p' && prev.v === ']') {
        const open = this.match[prevIdx];
        if (open >= 0) method = { name: '[computed]', at: open };
      }
      // a modifier before the name: `async m()`, `get x()`, `*g()`
      if (method) {
        let h = method.at;
        while (T[h - 1] && !T[h].nl && ((T[h - 1].t === 'id' && (T[h - 1].v === 'async' || T[h - 1].v === 'get' || T[h - 1].v === 'set')) || (T[h - 1].t === 'p' && T[h - 1].v === '*'))) h--;
        this.walk(i + 1, c, { params: true });
        let name = method.name;
        if (name === 'constructor' && opts.className) name = opts.className;
        else if (h !== method.at && T[h].t === 'id' && (T[h].v === 'get' || T[h].v === 'set')) name = `${T[h].v} ${name}`;
        this.addBlock(name, h, bodyIdx, 'method');
        this.walk(bodyIdx + 1, this.match[bodyIdx], {});
        return this.match[bodyIdx] + 1;
      }
    }

    this.walk(i + 1, c, {});
    return c + 1;
  }
}

/**
 * @param {string} src
 * @param {{typescript?: boolean, jsx?: boolean}} opts
 * @returns {{ok: boolean, functions: Array<{kind: string, name: string, start: number, end: number | undefined, at: number, mode: 'stmt'|'expr'}>}}
 *   `start` is the source offset where the function begins, `end` the offset after it (undefined when
 *   that is unclear), `at` where a counter goes. Offsets are UTF-16 code units, like `String.prototype.slice`.
 */
function findFunctions(src, opts = {}) {
  const finder = new Finder(src, { typescript: !!opts.typescript, jsx: !!opts.jsx });
  if (!finder.ok) return { ok: false, functions: [] };
  try {
    return { ok: true, functions: finder.run() };
  } catch {
    return { ok: false, functions: [] };
  }
}

module.exports = { findFunctions, tokenize };
