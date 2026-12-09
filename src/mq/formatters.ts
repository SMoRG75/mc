/**
 * Message bodies laid out for reading. JSON and XML usually travel as one long
 * line — 20 KB of order without a break — which F3 would show as exactly that.
 * Here they get one element or member to a line, indented by depth.
 *
 * Only the view changes. F5 copies the bytes as they are on the queue, and a
 * body that is not well-formed is shown as it came, never half laid out: a
 * broken message is often the very thing someone opened a queue to look at.
 */

export type BodyLanguage = 'json' | 'xml';

const INDENT = '  ';

/**
 * Which language a body is, if any — so that `formatBody` knows which of the
 * two to try. `hint` is the `Msd` of the message's RFH2 `mcd` folder when it
 * has one: what a JMS or broker application said the body is — 'jms_text',
 * 'jms_bytes', 'xml', 'xmlnsc', 'json', 'mrm', 'none' and so on.
 *
 * The hint wins over the content. The application that put the message knew
 * what it sent; the first character is only a guess, and a body the hint names
 * as JSON that is not JSON is shown as it came — the formatter says no, which
 * is worth seeing. A hint naming no language of its own (`jms_text`, `none`, a
 * domain mc has not heard of) leaves the decision to the content.
 */
export function bodyLanguage(text: string, hint: string | undefined): BodyLanguage | undefined {
  const domain = hint?.trim().toLowerCase() ?? '';
  if (XML_DOMAINS.has(domain)) return 'xml';
  if (domain === 'json') return 'json';
  if (OPAQUE_DOMAINS.has(domain)) return undefined;
  const first = text.replace(/^﻿/, '').trimStart()[0];
  return first === '{' || first === '[' ? 'json' : first === '<' ? 'xml' : undefined;
}

/**
 * Domains whose body is XML: the brokers' XML parsers, and JMS map and stream
 * messages, which IBM MQ's JMS client writes as `<map>` and `<stream>`.
 */
const XML_DOMAINS = new Set(['xml', 'xmlns', 'xmlnsc', 'jms_map', 'jms_stream']);

/**
 * Domains that say the body is neither, whatever it starts with: bytes, and
 * the brokers' message models for records and copybooks, where a `<` or `{`
 * in the first field is data.
 */
const OPAQUE_DOMAINS = new Set(['blob', 'jms_bytes', 'mrm', 'dfdl', 'jms_object']);

/** A body laid out, and which language it was read as; undefined to show it as it came. */
export function formatBody(
  text: string, hint: string | undefined,
): { language: BodyLanguage; text: string } | undefined {
  const language = bodyLanguage(text, hint);
  if (!language) return undefined;
  const formatted = language === 'json' ? formatJson(text) : formatXml(text);
  return formatted === undefined ? undefined : { language, text: formatted };
}

/**
 * JSON, indented — token by token rather than through `JSON.stringify`, which
 * would change what is being looked at: a number with more digits than a
 * double holds would lose them, a key that appears twice would appear once,
 * and `1.0` would become `1`. JSON.parse only says whether it is JSON at all.
 */
export function formatJson(text: string): string | undefined {
  const source = text.replace(/^﻿/, '');
  try {
    JSON.parse(source);
  } catch {
    return undefined;
  }
  // From here on the text is known to be valid JSON, which is what keeps the
  // scanning below this simple: every string is closed, every bracket matched.
  let out = '';
  let depth = 0;
  const newline = (): string => `\n${INDENT.repeat(depth)}`;
  for (let at = 0; at < source.length; at += 1) {
    const ch = source[at];
    if (ch === '"') {
      let end = at + 1;
      while (source[end] !== '"') end += source[end] === '\\' ? 2 : 1;
      out += source.slice(at, end + 1);
      at = end;
    } else if (ch === '{' || ch === '[') {
      let next = at + 1;
      while (isJsonSpace(source[next])) next += 1;
      if (source[next] === (ch === '{' ? '}' : ']')) {
        // An empty object or array stays on one line.
        out += ch + source[next];
        at = next;
      } else {
        depth += 1;
        out += ch + newline();
      }
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      out += newline() + ch;
    } else if (ch === ',') {
      out += `,${newline()}`;
    } else if (ch === ':') {
      out += ': ';
    } else if (!isJsonSpace(ch)) {
      out += ch;
    }
  }
  return out;
}

function isJsonSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

interface XmlToken {
  kind: 'open' | 'close' | 'empty' | 'text' | 'other';
  text: string;
  name?: string;
}

/**
 * XML split into tags and what lies between them. Undefined when it runs out
 * in the middle of a tag, comment or section — which is not XML, or not all
 * of it.
 */
function xmlTokens(source: string): XmlToken[] | undefined {
  const tokens: XmlToken[] = [];
  let at = 0;
  const until = (close: string, from: number): number => {
    const end = source.indexOf(close, from);
    return end < 0 ? -1 : end + close.length;
  };
  while (at < source.length) {
    if (source[at] !== '<') {
      const next = source.indexOf('<', at);
      const end = next < 0 ? source.length : next;
      tokens.push({ kind: 'text', text: source.slice(at, end) });
      at = end;
      continue;
    }
    let end: number;
    let kind: XmlToken['kind'] = 'other';
    if (source.startsWith('<!--', at)) {
      end = until('-->', at + 4);
    } else if (source.startsWith('<![CDATA[', at)) {
      // Character data is content: an element holding only a CDATA section
      // stays on one line, as one holding only text does.
      end = until(']]>', at + 9);
      kind = 'text';
    } else if (source.startsWith('<?', at)) {
      end = until('?>', at + 2);
    } else if (source.startsWith('<!', at)) {
      end = declarationEnd(source, at);
    } else {
      end = tagEnd(source, at);
      if (end > 0) kind = source[at + 1] === '/' ? 'close' : source[end - 2] === '/' ? 'empty' : 'open';
    }
    if (end < 0) return undefined;
    const text = source.slice(at, end);
    const name = kind === 'open' || kind === 'empty' || kind === 'close'
      ? /^<\/?([^\s/>]+)/.exec(text)?.[1]
      : undefined;
    if ((kind === 'open' || kind === 'empty' || kind === 'close') && !name) return undefined;
    tokens.push({ kind, text, name });
    at = end;
  }
  return tokens;
}

/** The end of a tag, past `>` — but not one inside a quoted attribute value. */
function tagEnd(source: string, from: number): number {
  let quote: string | undefined;
  for (let at = from + 1; at < source.length; at += 1) {
    const ch = source[at];
    if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return at + 1;
    } else if (ch === '<') {
      return -1;
    }
  }
  return -1;
}

/** The end of `<!DOCTYPE …>`, whose internal subset in `[…]` has `>`s of its own. */
function declarationEnd(source: string, from: number): number {
  let depth = 0;
  for (let at = from + 2; at < source.length; at += 1) {
    const ch = source[at];
    if (ch === '[') depth += 1;
    else if (ch === ']') depth -= 1;
    else if (ch === '>' && depth === 0) return at + 1;
  }
  return -1;
}

/**
 * XML, one element to a line and indented by depth. An element with nothing
 * but text in it stays on its line — `<Name>Ann</Name>` — and the text is
 * left exactly as it is. Between elements, whitespace-only text is dropped and
 * other text is trimmed onto its own line; in mixed content, as in XHTML, that
 * is a change of whitespace, which a view can afford and a copy could not.
 *
 * Tags that do not pair up, or no element at all, mean it is not XML: the body
 * is then shown as it came.
 */
export function formatXml(text: string): string | undefined {
  const tokens = xmlTokens(text.replace(/^﻿/, ''));
  if (!tokens) return undefined;
  const lines: string[] = [];
  const open: string[] = [];
  let elements = 0;
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at]!;
    const indent = INDENT.repeat(open.length);
    if (token.kind === 'text') {
      const trimmed = token.text.trim();
      if (trimmed) lines.push(indent + trimmed);
    } else if (token.kind === 'open') {
      elements += 1;
      const next = tokens[at + 1];
      const after = tokens[at + 2];
      if (next?.kind === 'close' && next.name === token.name) {
        lines.push(indent + token.text + next.text);
        at += 1;
      } else if (next?.kind === 'text' && after?.kind === 'close' && after.name === token.name) {
        lines.push(indent + token.text + next.text + after.text);
        at += 2;
      } else {
        lines.push(indent + token.text);
        open.push(token.name!);
      }
    } else if (token.kind === 'close') {
      if (open.pop() !== token.name) return undefined;
      lines.push(INDENT.repeat(open.length) + token.text);
    } else {
      if (token.kind === 'empty') elements += 1;
      lines.push(indent + token.text);
    }
  }
  if (open.length > 0 || elements === 0) return undefined;
  return lines.join('\n');
}
