import { SitefileError } from './errors.js';

/**
 * A small, safe YAML subset parser (no dependencies, no code execution).
 *
 * Supported:
 * - Block style by indentation (spaces only; a tab in indentation is an error).
 * - Mappings `key: value`, nested mappings, sequences `- item`, sequences of
 *   mappings (`- name: a` / `  url: /a`), mappings of sequences (including
 *   the indentless form), arbitrary nesting up to 64 levels.
 * - Scalars: "double" quoted (escapes \" \\ \n \t), 'single' quoted ('' escape),
 *   plain strings (trimmed; ` #` begins a comment), `true`/`false`, integers
 *   and decimals (numbers), `null` / `~` / empty (null). Dates such as
 *   2026-01-02 stay strings.
 * - Flow collections on a single line: `[a, b, {x: 1}]`, `{a: 1, b: [2, 3]}`.
 * - Block scalars `|` (literal) and `>` (folded) with optional `-` / `+`
 *   chomping; the indentation comes from the first content line.
 * - Comments, blank lines, an optional leading `---` and a trailing `...`.
 * - Keys are plain or quoted scalars and are always strings. Duplicate keys
 *   are an error. A `__proto__` key is stored as ordinary own data.
 * - Anchors and aliases (issue #359): `&name` before a value (a scalar, a flow
 *   collection, a block scalar, or a block on the lines below) names it, and
 *   `*name` is a copy of the value the name had last. A name runs to the next
 *   space or flow indicator (`,[]{}`). An alias must come after its anchor, so
 *   a value cannot contain itself.
 * - Merge keys: a plain `<<` key whose value is a mapping or a list of mappings
 *   (usually aliases) adds their keys to the mapping it is in. A key written in
 *   the mapping wins wherever it is; among several sources the first wins. The
 *   merged keys take the place of the `<<` key. Merging is shallow. A quoted
 *   `"<<"` is an ordinary key.
 * - An empty document is `null`.
 *
 * Aliases are bounded: the values all aliases of a document stand for may hold
 * at most {@link MAX_ALIAS_NODES} nodes together (a scalar, a mapping and a
 * sequence are one node each, plus what they hold), and an alias may not nest
 * deeper than the 64 levels. Both are E_DATA at the alias.
 *
 * Not supported (E_DATA at the offending line and column): tags (`!`), an
 * anchor or alias on a mapping key, multiple documents, complex keys (`? `),
 * multi-line flow collections, multi-line plain or quoted scalars, block
 * scalar indentation indicators, tabs for indentation.
 *
 * `firstLine` is the 1-based file line of the first line of `text`, so errors
 * point at the right place when the YAML is embedded in another file.
 */
export function parseYaml(text: string, file: string, firstLine = 1): unknown {
  return parseYamlDocument(text, file, firstLine, false);
}

const MAX_DEPTH = 64;
/** How many nodes the aliases of one document may stand for in total. */
export const MAX_ALIAS_NODES = 100_000;
const INT_RE = /^-?\d+$/;
const DECIMAL_RE = /^-?\d+\.\d+$/;

type Fail = (detail: string, column: number) => never;

interface Line {
  /** 1-based line within the parsed text. */
  readonly no: number;
  readonly raw: string;
  /** Column offset (0-based) of `text` within the line. */
  indent: number;
  text: string;
  /** Indent of the enclosing block parent (for block scalars). */
  parent: number;
}

interface KeyInfo {
  key: string;
  /** Index in `line.text` just after the colon. */
  valueIdx: number;
  /** A plain `<<`: a merge key. */
  merge: boolean;
}

/**
 * Like parseYaml; with `rootMapping` the document must be a mapping (or empty)
 * and indented content at the top is rejected. Used by frontmatter.
 */
export function parseYamlDocument(text: string, file: string, firstLine: number, rootMapping: boolean): unknown {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const base = firstLine - 1;
  const lines: Line[] = src.split('\n').map((r, i) => {
    const raw = r.replace(/\r$/, '');
    let indent = 0;
    while (raw[indent] === ' ') indent++;
    return { no: i + 1, raw, indent, text: raw.slice(indent), parent: -1 };
  });
  const failAt = (line: Line, detail: string, column: number): never => {
    throw new SitefileError('E_DATA', detail, { file, line: line.no + base, column });
  };

  // Document markers.
  let started = false;
  let sawStart = false;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as Line;
    if (l.indent === 0) {
      const t = l.raw.trimEnd();
      if (t === '---' || l.raw.startsWith('--- ')) {
        if (t !== '---') failAt(l, 'content on the document marker line is not supported', 5);
        if (started || sawStart) failAt(l, 'multiple documents are not supported', 1);
        sawStart = true;
        l.text = '';
        continue;
      }
      if (t === '...') {
        for (let j = i + 1; j < lines.length; j++) {
          const rest = (lines[j] as Line).text.trim();
          if (rest !== '' && !rest.startsWith('#')) failAt(lines[j] as Line, 'multiple documents are not supported', 1);
        }
        end = i;
        break;
      }
    }
    const tt = l.text.trim();
    if (!started && tt !== '' && !tt.startsWith('#')) started = true;
  }
  lines.length = end;

  const p = new Parser(lines, base, failAt);
  const first = p.peek();
  if (!first) return null;
  if (first.indent > 0 && rootMapping) failAt(first, 'unexpected indentation', first.indent + 1);
  if (rootMapping) {
    if (isItem(first.text)) failAt(first, 'list item without a preceding key', first.indent + 1);
    if (!p.tryKey(first)) failAt(first, "expected 'key: value'", first.indent + 1);
  }
  const value = p.nodeAt(first);
  const extra = p.peek();
  if (extra) failAt(extra, extra.indent > first.indent ? 'unexpected indentation' : 'unexpected content', extra.indent + 1);
  return value;
}

function isItem(text: string): boolean {
  return /^-(?:[ \t]|$)/.test(text);
}

const isMapping = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** How many nodes a value holds: itself and everything in it. */
function countNodes(v: unknown): number {
  if (Array.isArray(v)) return v.reduce((n: number, x) => n + countNodes(x), 1);
  if (isMapping(v)) return Object.values(v).reduce((n: number, x) => n + countNodes(x), 1);
  return 1;
}

/** How many levels of collections a value has: 0 for a scalar. */
function heightOf(v: unknown): number {
  if (Array.isArray(v)) return 1 + v.reduce((h: number, x) => Math.max(h, heightOf(x)), 0);
  if (isMapping(v)) return 1 + Object.values(v).reduce((h: number, x) => Math.max(h, heightOf(x)), 0);
  return 0;
}

function copyOf(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(copyOf);
  // fromEntries defines own data properties, so a `__proto__` key stays data.
  if (isMapping(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copyOf(x)]));
  return v;
}

/** The anchors of one document, and how much its aliases have expanded to. */
class Anchors {
  private readonly known = new Map<string, { readonly value: unknown; readonly nodes: number; readonly height: number }>();
  private expanded = 0;

  define(name: string, value: unknown): void {
    this.known.set(name, { value, nodes: countNodes(value), height: heightOf(value) });
  }

  /** A copy of what `name` stands for, for an alias inside `depth` collections. */
  resolve(name: string, depth: number, fail: Fail, col: number): unknown {
    const a = this.known.get(name);
    if (!a) return fail(`unknown anchor '${name}' (an alias *name needs &name before it; quote a value that starts with '*')`, col);
    if (depth + a.height > MAX_DEPTH) return fail(`nesting is deeper than ${MAX_DEPTH} levels`, col);
    this.expanded += a.nodes;
    if (this.expanded > MAX_ALIAS_NODES) return fail(`aliases expand to more than ${MAX_ALIAS_NODES} nodes`, col);
    return copyOf(a.value);
  }
}

/** The name of the `&name` or `*name` at t[i], and the index after it: it runs to whitespace or a flow indicator. */
function propertyName(t: string, i: number): [string, number] {
  let j = i + 1;
  while (j < t.length && !' \t,[]{}'.includes(t[j] as string)) j++;
  return [t.slice(i + 1, j), j];
}

/**
 * The entries of a mapping with the keys of its `<<` value added where the `<<` key was (`at` entries before
 * it): a key the mapping has is kept, and among several sources the first that has a key gives it.
 */
function withMerge(map: Map<string, unknown>, at: number, from: unknown, bad: () => never): Map<string, unknown> {
  const merged = new Map<string, unknown>();
  for (const source of Array.isArray(from) ? from : [from]) {
    if (!isMapping(source)) return bad();
    for (const [k, v] of Object.entries(source)) if (!map.has(k) && !merged.has(k)) merged.set(k, v);
  }
  const entries = [...map];
  return new Map([...entries.slice(0, at), ...merged, ...entries.slice(at)]);
}

const MERGE_SHAPE = 'a merge key (<<) takes a mapping or a list of mappings';

class Parser {
  pos = 0;
  depth = 0;
  readonly anchors = new Anchors();

  constructor(
    readonly lines: Line[],
    readonly base: number,
    readonly failAt: (line: Line, detail: string, column: number) => never,
  ) {}

  /** Next significant line (skipping blanks and comments); leaves pos on it. */
  peek(): Line | undefined {
    while (this.pos < this.lines.length) {
      const l = this.lines[this.pos] as Line;
      const t = l.text.trim();
      if (t === '' || t.startsWith('#')) {
        this.pos++;
        continue;
      }
      if (l.text.startsWith('\t')) this.failAt(l, 'tabs are not allowed for indentation', l.indent + 1);
      return l;
    }
    return undefined;
  }

  private fail(line: Line): Fail {
    return (detail, column) => this.failAt(line, detail, column);
  }

  private enter(line: Line): void {
    if (++this.depth > MAX_DEPTH) this.failAt(line, `nesting is deeper than ${MAX_DEPTH} levels`, line.indent + 1);
  }

  /** Parse the next node if it is indented at least `minIndent`, else null. */
  private parseNode(minIndent: number): unknown {
    const line = this.peek();
    if (!line || line.indent < minIndent) return null;
    return this.nodeAt(line);
  }

  /** Parse the node starting on `line` (which must be the current line). */
  nodeAt(line: Line): unknown {
    if (isItem(line.text)) return this.parseSeq(line.indent);
    if (this.tryKey(line)) return this.parseMap(line.indent);
    return this.inlineValue(line, 0, line.parent);
  }

  private parseSeq(n: number): unknown[] {
    const first = this.lines[this.pos] as Line;
    this.enter(first);
    const out: unknown[] = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < n) break;
      if (line.indent > n) this.failAt(line, 'unexpected indentation', line.indent + 1);
      if (!isItem(line.text)) break;
      const m = /^-( *)(.*)$/.exec(line.text) as RegExpExecArray;
      const spaces = (m[1] as string).length;
      const rest = m[2] as string;
      if (rest === '' || (spaces > 0 && rest.startsWith('#'))) {
        this.pos++;
        out.push(this.parseNode(n + 1));
      } else {
        line.indent = n + 1 + spaces;
        line.text = rest;
        line.parent = n;
        const anchor = this.anchorAlone(line, 0);
        if (anchor === undefined) out.push(this.nodeAt(line));
        else {
          // `- &name` and the item on the lines below.
          this.pos++;
          const value = this.parseNode(n + 1);
          this.anchors.define(anchor, value);
          out.push(value);
        }
      }
    }
    this.depth--;
    return out;
  }

  private parseMap(n: number): unknown {
    const first = this.lines[this.pos] as Line;
    this.enter(first);
    let map = new Map<string, unknown>();
    let merge: { readonly at: number; readonly from: unknown; readonly line: Line; readonly column: number } | undefined;
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < n) break;
      if (line.indent > n) this.failAt(line, 'unexpected indentation', line.indent + 1);
      if (isItem(line.text)) this.failAt(line, 'list item without a preceding key', line.indent + 1);
      const k = this.tryKey(line);
      if (!k) this.failAt(line, "expected 'key: value'", line.indent + 1);
      const { key, valueIdx, merge: isMerge } = k as KeyInfo;
      const column = line.indent + 1;
      if (isMerge ? merge !== undefined : map.has(key)) this.failAt(line, `duplicate key '${key}'`, column);
      const rest = line.text.slice(valueIdx);
      const trimmed = rest.trim();
      // The value on the lines below: a deeper block, or a list at the key's own indentation.
      const below = (): unknown => {
        this.pos++;
        const next = this.peek();
        if (next && next.indent > n) return this.nodeAt(next);
        if (next && next.indent === n && isItem(next.text)) return this.parseSeq(n);
        return null;
      };
      let value: unknown;
      if (trimmed === '' || trimmed.startsWith('#')) value = below();
      else {
        const anchor = this.anchorAlone(line, valueIdx);
        if (anchor === undefined) value = this.inlineValue(line, valueIdx, n);
        else {
          // `key: &name` and the value on the lines below.
          value = below();
          this.anchors.define(anchor, value);
        }
      }
      if (isMerge) merge = { at: map.size, from: value, line, column };
      else map.set(key, value);
    }
    this.depth--;
    if (merge) {
      const m = merge;
      map = withMerge(map, m.at, m.from, () => this.failAt(m.line, MERGE_SHAPE, m.column));
    }
    // fromEntries defines own data properties, so a `__proto__` key is safe.
    return Object.fromEntries(map);
  }

  /**
   * The name when `line.text` from `idx` is `&name` and nothing else (but a comment): the anchored node is
   * on the lines below.
   */
  private anchorAlone(line: Line, idx: number): string | undefined {
    const t = line.text.slice(idx);
    const lead = t.length - t.trimStart().length;
    if (t[lead] !== '&') return undefined;
    const [name, end] = propertyName(t, lead);
    const after = t.slice(end).trim();
    if (after !== '' && !after.startsWith('#')) return undefined;
    if (name === '') this.failAt(line, 'an anchor needs a name', line.indent + idx + lead + 1);
    return name;
  }

  /** If `line` is `key: ...`, return the key; throws for unsupported forms. */
  tryKey(line: Line): KeyInfo | null {
    return keyOf(line.text, line.indent + 1, this.fail(line));
  }

  /**
   * Parse the scalar/flow/block-scalar value that starts at `line.text[idx]`.
   * Advances pos past everything consumed.
   */
  private inlineValue(line: Line, idx: number, parentIndent: number): unknown {
    const t = line.text.slice(idx);
    const lead = t.length - t.trimStart().length;
    const s = t.slice(lead);
    const col = line.indent + idx + lead + 1;
    const fail = this.fail(line);
    const first = s[0];

    if (first === '|' || first === '>') return this.blockScalar(line, s, col, parentIndent);
    if (first === '[' || first === '{') {
      const [v, end] = parseFlow(s, 0, col, fail, this.depth + 1, this.anchors);
      assertTrailing(s.slice(end), col + end, fail);
      this.pos++;
      return v;
    }
    if (first === '"' || first === "'") {
      const [v, end] = parseQuoted(s, col, fail);
      assertTrailing(s.slice(end), col + end, fail);
      this.pos++;
      return v;
    }
    if (first === '&') {
      const [name, end] = propertyName(s, 0);
      if (name === '') fail('an anchor needs a name', col);
      const body = s.slice(end).trimStart();
      let value: unknown;
      if (body === '' || body.startsWith('#')) {
        // An anchor on a line of its own: the node is below, indented at least as much.
        this.pos++;
        value = this.parseNode(line.indent);
      } else {
        const at = col + s.length - body.length;
        if (body.startsWith('*')) fail('an alias cannot have an anchor', at);
        if (body.startsWith('&')) fail('a value takes one anchor', at);
        value = this.inlineValue(line, idx + lead + end, parentIndent);
      }
      this.anchors.define(name, value);
      return value;
    }
    if (first === '*') {
      const [name, end] = propertyName(s, 0);
      if (name === '') fail('an alias needs a name', col);
      assertTrailing(s.slice(end), col + end, fail);
      const value = this.anchors.resolve(name, this.depth, fail, col);
      this.pos++;
      return value;
    }
    if (first === '!') fail('tags are not supported', col);
    if (/^-(?:[ \t]|$)/.test(s)) fail('a list item is not allowed here', col);
    if (/^\?(?:[ \t]|$)/.test(s)) fail('complex keys are not supported', col);
    const plain = stripComment(s).trim();
    if (/:(?:[ \t]|$)/.test(plain)) fail('nested maps on one line are not supported', col);
    this.pos++;
    return plainScalar(plain);
  }

  private blockScalar(line: Line, s: string, col: number, parentIndent: number): string {
    const fail = this.fail(line);
    const m = /^([|>])([+-]?)([0-9]?)([ \t]+#.*|[ \t]*)$/.exec(s);
    if (!m) return fail('invalid block scalar header', col);
    if (m[3]) fail('block scalar indentation indicators are not supported', col);
    const style = m[1] as string;
    const chomp = m[2] as string;
    this.pos++;

    const content: string[] = [];
    let blockIndent = -1;
    while (this.pos < this.lines.length) {
      const l = this.lines[this.pos] as Line;
      const raw = l.raw;
      if (raw.trim() === '') {
        content.push('');
        this.pos++;
        continue;
      }
      let ind = 0;
      while (raw[ind] === ' ') ind++;
      if (blockIndent < 0) {
        if (ind <= parentIndent) break;
        blockIndent = ind;
      } else if (ind < blockIndent) {
        if (ind <= parentIndent) break;
        this.failAt(l, 'bad indentation in block scalar', ind + 1);
      }
      content.push(raw.slice(blockIndent));
      this.pos++;
    }

    let end = content.length;
    while (end > 0 && content[end - 1] === '') end--;
    const trailing = content.length - end;
    const body = content.slice(0, end);
    if (body.length === 0) return chomp === '+' ? '\n'.repeat(trailing) : '';
    const text = style === '|' ? body.join('\n') : fold(body);
    const suffix = chomp === '-' ? '' : chomp === '+' ? '\n'.repeat(trailing + 1) : '\n';
    return text + suffix;
  }
}

/** If `t` (at column `col`) is `key: ...`, the key; throws for unsupported forms. */
function keyOf(t: string, col: number, fail: Fail): KeyInfo | null {
  if (t[0] === '?' && (t.length === 1 || /\s/.test(t[1] as string))) fail('complex keys are not supported', col);
  const c0 = t[0];
  if (c0 === '"' || c0 === "'") {
    const [key, end] = parseQuoted(t, col, fail);
    let i = end;
    while (t[i] === ' ' || t[i] === '\t') i++;
    if (t[i] === ':' && (i + 1 >= t.length || t[i + 1] === ' ' || t[i + 1] === '\t')) return { key, valueIdx: i + 1, merge: false };
    return null;
  }
  if (c0 === '[' || c0 === '{') return null;
  if (c0 === '&' || c0 === '*') {
    // An anchor or alias and then a value is not a key line. One on a key (`&a key: value` anchors the key) is not supported.
    let i = propertyName(t, 0)[1];
    while (t[i] === ' ' || t[i] === '\t') i++;
    const rest = t.slice(i);
    if (c0 === '*' ? /^:(?:[ \t]|$)/.test(rest) : keyOf(rest, col + i, fail) !== null) fail('an anchor or alias on a mapping key is not supported', col);
    return null;
  }
  const ci = commentIndex(t);
  const head = ci === -1 ? t : t.slice(0, ci);
  const m = /:(?:[ \t]|$)/.exec(head);
  if (!m) return null;
  const key = head.slice(0, m.index).trim();
  if (key === '') fail('empty key', col);
  if (key.startsWith('!')) fail('tags are not supported', col);
  return { key, valueIdx: m.index + 1, merge: key === '<<' };
}

function fold(lines: string[]): string {
  let out = '';
  let blanks = 0;
  let prev: string | null = null;
  for (const line of lines) {
    if (line === '') {
      blanks++;
      continue;
    }
    if (prev === null) {
      out = '\n'.repeat(blanks) + line;
    } else {
      const more = /^[ \t]/.test(prev) || /^[ \t]/.test(line);
      if (more) out += '\n'.repeat(blanks + 1);
      else if (blanks === 0) out += ' ';
      else out += '\n'.repeat(blanks);
      out += line;
    }
    blanks = 0;
    prev = line;
  }
  return out;
}

function commentIndex(t: string): number {
  const m = /(^|[ \t])#/.exec(t);
  return m ? m.index : -1;
}

function stripComment(t: string): string {
  const i = commentIndex(t);
  return i === -1 ? t : t.slice(0, i);
}

function plainScalar(p: string): string | number | boolean | null {
  if (p === '' || p === '~' || p === 'null') return null;
  if (p === 'true') return true;
  if (p === 'false') return false;
  if (INT_RE.test(p) || DECIMAL_RE.test(p)) return Number(p);
  return p;
}

/** Only whitespace or a ` #` comment may follow a closed value. */
function assertTrailing(rest: string, col: number, fail: Fail): void {
  const r = rest.trim();
  if (r === '' || (r.startsWith('#') && /^[ \t]/.test(rest))) return;
  fail(`unexpected text after value: '${r}'`, col + rest.length - rest.trimStart().length);
}

/** Parse a quoted string at t[0]; returns the value and the index after it. */
function parseQuoted(t: string, col: number, fail: Fail): [string, number] {
  const q = t[0] as string;
  let out = '';
  let i = 1;
  while (i < t.length) {
    const c = t[i] as string;
    if (q === '"' && c === '\\') {
      const n = t[i + 1];
      const map: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', t: '\t' };
      if (n === undefined || map[n] === undefined) return fail(`unsupported escape '\\${n ?? ''}'`, col + i);
      out += map[n];
      i += 2;
    } else if (q === "'" && c === "'" && t[i + 1] === "'") {
      out += "'";
      i += 2;
    } else if (c === q) {
      return [out, i + 1];
    } else {
      out += c;
      i++;
    }
  }
  return fail('unterminated quoted string', col);
}

const WS = (c: string | undefined): boolean => c === ' ' || c === '\t';

/**
 * Parse a flow collection or value starting at t[start]. `col` is the column
 * of t[0]. Returns the value and the index just after it.
 */
function parseFlow(t: string, start: number, col: number, fail: Fail, depth: number, anchors: Anchors): [unknown, number] {
  if (depth > MAX_DEPTH) return fail(`nesting is deeper than ${MAX_DEPTH} levels`, col + start);
  const c = t[start];
  if (c === '[') return parseFlowSeq(t, start, col, fail, depth, anchors);
  if (c === '{') return parseFlowMap(t, start, col, fail, depth, anchors);
  return fail('expected a flow collection', col + start);
}

function parseFlowSeq(t: string, start: number, col: number, fail: Fail, depth: number, anchors: Anchors): [unknown, number] {
  const open = col + start;
  const items: unknown[] = [];
  let i = start + 1;
  for (;;) {
    while (WS(t[i])) i++;
    if (i >= t.length) return fail("unterminated list: missing ']'", open);
    if (t[i] === ']') {
      i++;
      break;
    }
    if (t[i] === ',') return fail('empty list item', col + i);
    const [v, ni] = parseFlowValue(t, i, col, fail, depth, open, "unterminated list: missing ']'", false, anchors);
    items.push(v);
    i = ni;
    while (WS(t[i])) i++;
    if (t[i] === ',') i++;
    else if (i >= t.length) return fail("unterminated list: missing ']'", open);
    else if (t[i] !== ']') return fail("expected ',' or ']'", col + i);
  }
  return [items, i];
}

function parseFlowMap(t: string, start: number, col: number, fail: Fail, depth: number, anchors: Anchors): [unknown, number] {
  const open = col + start;
  const unterminated = "unterminated map: missing '}'";
  let map = new Map<string, unknown>();
  let merge: { readonly at: number; readonly from: unknown; readonly column: number } | undefined;
  let i = start + 1;
  for (;;) {
    while (WS(t[i])) i++;
    if (i >= t.length) return fail(unterminated, open);
    if (t[i] === '}') {
      i++;
      break;
    }
    if (t[i] === ',') return fail('empty map entry', col + i);

    // key
    const keyCol = col + i;
    let key: string;
    let isMerge = false;
    if (t[i] === '"' || t[i] === "'") {
      const [k, len] = parseQuoted(t.slice(i), col + i, fail);
      key = k;
      i += len;
      while (WS(t[i])) i++;
      if (t[i] !== ':') return fail("expected ':' after key", col + i);
      i++;
    } else {
      let j = i;
      while (j < t.length && t[j] !== ',' && t[j] !== '}' && t[j] !== ']') {
        if (t[j] === ':' && (j + 1 >= t.length || ' \t,}]'.includes(t[j + 1] as string))) break;
        j++;
      }
      if (j >= t.length) return fail(unterminated, open);
      if (t[j] !== ':') return fail("expected ':' after key", keyCol);
      key = t.slice(i, j).trim();
      if (key === '') return fail('empty key', keyCol);
      if (/^[&*]/.test(key)) return fail('an anchor or alias on a mapping key is not supported', keyCol);
      if (key.startsWith('!')) return fail('tags are not supported', keyCol);
      if (/^[\[{]/.test(key)) return fail('complex keys are not supported', keyCol);
      isMerge = key === '<<';
      i = j + 1;
    }
    if (isMerge ? merge !== undefined : map.has(key)) return fail(`duplicate key '${key}'`, keyCol);

    // value
    while (WS(t[i])) i++;
    let value: unknown = null;
    if (i >= t.length) return fail(unterminated, open);
    if (t[i] !== ',' && t[i] !== '}') {
      const [v, ni] = parseFlowValue(t, i, col, fail, depth, open, unterminated, true, anchors);
      value = v;
      i = ni;
    }
    if (isMerge) merge = { at: map.size, from: value, column: keyCol };
    else map.set(key, value);
    while (WS(t[i])) i++;
    if (t[i] === ',') i++;
    else if (i >= t.length) return fail(unterminated, open);
    else if (t[i] !== '}') return fail("expected ',' or '}'", col + i);
  }
  if (merge) {
    const m = merge;
    map = withMerge(map, m.at, m.from, () => fail(MERGE_SHAPE, m.column));
  }
  return [Object.fromEntries(map), i];
}

function parseFlowValue(
  t: string,
  i: number,
  col: number,
  fail: Fail,
  depth: number,
  open: number,
  unterminated: string,
  inMap: boolean,
  anchors: Anchors,
): [unknown, number] {
  const c = t[i] as string;
  if (c === '[' || c === '{') return parseFlow(t, i, col, fail, depth + 1, anchors);
  if (c === '&' || c === '*') {
    const [name, end] = propertyName(t, i);
    if (name === '') return fail(c === '&' ? 'an anchor needs a name' : 'an alias needs a name', col + i);
    let j = end;
    while (WS(t[j])) j++;
    if (j >= t.length) return fail(unterminated, open);
    const closes = t[j] === ',' || t[j] === ']' || t[j] === '}';
    if (c === '*') {
      if (!closes) return fail('unexpected text after an alias', col + j);
      return [anchors.resolve(name, depth, fail, col + i), end];
    }
    if (t[j] === '*') return fail('an alias cannot have an anchor', col + j);
    if (t[j] === '&') return fail('a value takes one anchor', col + j);
    // `&name` before `,`, `]` or `}` anchors an empty value.
    const [value, next]: [unknown, number] = closes ? [null, end] : parseFlowValue(t, j, col, fail, depth, open, unterminated, inMap, anchors);
    anchors.define(name, value);
    return [value, next];
  }
  if (c === '"' || c === "'") {
    const [v, len] = parseQuoted(t.slice(i), col + i, fail);
    return [v, i + len];
  }
  let j = i;
  while (j < t.length && t[j] !== ',' && t[j] !== ']' && t[j] !== '}') j++;
  if (j >= t.length) return fail(unterminated, open);
  const raw = t.slice(i, j).trim();
  if (raw.startsWith('!')) return fail('tags are not supported', col + i);
  if (/:(?:\s|$)/.test(raw) || /^[|>]/.test(raw)) {
    return fail(inMap ? 'nested maps on one line are not supported' : 'unsupported list item', col + i);
  }
  return [plainScalar(raw), j];
}
