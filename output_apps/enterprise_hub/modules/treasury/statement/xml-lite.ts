import { StatementParseError } from './statement.types';

/**
 * Minimal XML reader for bank statements. It builds an element tree with namespace prefixes
 * dropped, decodes the five predefined entities and numeric character references, and REFUSES any
 * DOCTYPE / ENTITY declaration (no external or user-defined entities: no XXE, no entity blow-up).
 */
export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  text: string;
  children: XmlNode[];
}

const MAX_DEPTH = 64;
const MAX_NODES = 500_000;

function decode(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

const local = (qname: string): string => qname.slice(qname.indexOf(':') + 1);

const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';

/**
 * Linear-time attribute scanner (no backtracking regex): every step advances `i`.
 * Accepts `name = "v"` and `name = 'v'`; anything else is skipped.
 */
function attributes(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const n = raw.length;
  let i = 0;
  while (i < n) {
    while (i < n && isSpace(raw[i])) i += 1;
    const nameStart = i;
    while (i < n && !isSpace(raw[i]) && raw[i] !== '=') i += 1;
    const name = raw.slice(nameStart, i);
    while (i < n && isSpace(raw[i])) i += 1;
    if (i >= n) break;
    if (raw[i] !== '=') continue; // bare name, already consumed
    i += 1;
    while (i < n && isSpace(raw[i])) i += 1;
    const quote = raw[i];
    if (quote !== '"' && quote !== "'") continue;
    const close = raw.indexOf(quote, i + 1);
    if (close === -1) break;
    if (name !== '') out[local(name)] = decode(raw.slice(i + 1, close));
    i = close + 1;
  }
  return out;
}

export function parseXml(source: string): XmlNode {
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) {
    throw new StatementParseError('XML with a DOCTYPE or ENTITY declaration is refused.');
  }
  const root: XmlNode = { name: '#document', attrs: {}, text: '', children: [] };
  const stack: XmlNode[] = [root];
  // Sticky regexes anchored at one '<' each; comments, CDATA and processing
  // instructions are found with indexOf, so no pattern can rescan the input.
  const closeTag = /<\/([^\s>]+)\s*>/y;
  const openTag = /<([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/y;
  const bad = (): StatementParseError => new StatementParseError('Malformed XML: invalid markup.');
  let index = 0;
  let nodes = 0;
  let lt: number;
  while ((lt = source.indexOf('<', index)) !== -1) {
    const top = stack[stack.length - 1];
    if (lt > index) top.text += decode(source.slice(index, lt));
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      if (end === -1) throw bad();
      index = end + 3;
    } else if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      if (end === -1) throw bad();
      top.text += source.slice(lt + 9, end);
      index = end + 3;
    } else if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt + 2);
      if (end === -1) throw bad();
      index = end + 2;
    } else if (source.startsWith('</', lt)) {
      closeTag.lastIndex = lt;
      const m = closeTag.exec(source);
      if (m === null) throw bad();
      if (stack.length < 2 || top.name !== local(m[1])) {
        throw new StatementParseError(`Malformed XML: unexpected closing tag </${m[1]}>.`);
      }
      stack.pop();
      index = closeTag.lastIndex;
    } else {
      openTag.lastIndex = lt;
      const m = openTag.exec(source);
      if (m === null) throw bad();
      if (++nodes > MAX_NODES) throw new StatementParseError('XML is too large.');
      const node: XmlNode = { name: local(m[1]), attrs: attributes(m[2] ?? ''), text: '', children: [] };
      top.children.push(node);
      if (m[3] !== '/') {
        if (stack.length > MAX_DEPTH) throw new StatementParseError('XML is nested too deeply.');
        stack.push(node);
      }
      index = openTag.lastIndex;
    }
  }
  if (stack.length !== 1) throw new StatementParseError('Malformed XML: unclosed element.');
  if (source.slice(index).trim() !== '') throw new StatementParseError('Malformed XML: trailing text.');
  return root;
}

export function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return node?.children.find((c) => c.name === name);
}

export function children(node: XmlNode | undefined, name: string): XmlNode[] {
  return node ? node.children.filter((c) => c.name === name) : [];
}

/** Text of the element reached by following `path`, trimmed; undefined when absent or empty. */
export function textAt(node: XmlNode | undefined, ...path: string[]): string | undefined {
  let cur = node;
  for (const name of path) cur = child(cur, name);
  const value = cur?.text.trim();
  return value ? value : undefined;
}

/** Descendants (any depth) with this name, document order. */
export function descendants(node: XmlNode, name: string): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (n: XmlNode) => {
    for (const c of n.children) {
      if (c.name === name) out.push(c);
      walk(c);
    }
  };
  walk(node);
  return out;
}
