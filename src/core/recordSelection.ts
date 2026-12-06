import type { Column } from './copybook';
import { UserFacingError } from './errors';
import type { Cell } from './recordDecode';

/**
 * Which records the Alt+F3 view shows: File Manager's record selection
 * criteria, as one line someone types.
 *
 *     CUST-STATUS = 'A' AND CUST-BALANCE > 1000
 *     REC-TYPE = 'D' OR (REC-TYPE = 'H' AND NOT RUN-DATE = '20261201')
 *     SALES > 500                      -- any of SALES(1) … SALES(12)
 *
 * A field is named as its column is headed, `AMOUNT(2)`; a field in a table
 * named without subscripts holds when any occurrence the record has does. A
 * number compares as a number and a quoted value as text, trailing blanks
 * ignored. A field whose bytes are not what its picture says — red in the
 * table — or that the record does not reach never matches: it holds no value
 * to compare, and those records are better found by what else is in them.
 */
export interface Selection {
  /** The test, on a record's cells as `tableCells` gives them. */
  matches(cells: readonly (Cell | undefined)[]): boolean;
}

type Operator = '=' | '<>' | '>' | '<' | '>=' | '<=' | 'contains';

type Node =
  | { kind: 'and' | 'or'; left: Node; right: Node }
  | { kind: 'not'; node: Node }
  | { kind: 'compare'; columns: number[]; op: Operator; value: Value };

type Value = { text: string; number?: undefined } | { text: string; number: string };

const OPERATORS: Record<string, Operator> = {
  '=': '=', '==': '=', EQ: '=',
  '<>': '<>', '¬=': '<>', '!=': '<>', NE: '<>',
  '>': '>', GT: '>',
  '<': '<', LT: '<',
  '>=': '>=', GE: '>=',
  '<=': '<=', LE: '<=',
  CONTAINS: 'contains', CO: 'contains',
};

/** Undefined for an empty line: every record. */
export function parseSelection(source: string, columns: readonly Column[]): Selection | undefined {
  if (source.trim() === '') return undefined;
  const node = new Parser(source, columns).parse();
  return { matches: (cells) => evaluate(node, cells) };
}

class Parser {
  private at = 0;

  constructor(private readonly source: string, private readonly columns: readonly Column[]) {}

  parse(): Node {
    const node = this.or();
    this.space();
    if (this.at < this.source.length) this.fail(`'${this.source.slice(this.at, this.at + 12)}' is not understood here`);
    return node;
  }

  private or(): Node {
    let node = this.and();
    while (this.keyword('OR') || this.symbol('|')) node = { kind: 'or', left: node, right: this.and() };
    return node;
  }

  private and(): Node {
    let node = this.unary();
    while (this.keyword('AND') || this.symbol('&')) node = { kind: 'and', left: node, right: this.unary() };
    return node;
  }

  private unary(): Node {
    if (this.keyword('NOT') || this.symbol('¬') || this.symbol('!')) return { kind: 'not', node: this.unary() };
    if (this.symbol('(')) {
      const node = this.or();
      if (!this.symbol(')')) this.fail('a ( has no )');
      return node;
    }
    return this.comparison();
  }

  private comparison(): Node {
    this.space();
    const start = this.at;
    const name = this.name();
    if (!name) this.fail(this.at >= this.source.length ? 'a field name is missing at the end' : 'a field name was expected');
    const columns = this.resolve(name, start);
    this.space();
    const op = this.operator();
    if (!op) this.fail(`${name} needs a comparison after it: = <> > < >= <= or CONTAINS`);
    const value = this.value();
    if (!value) this.fail(`${name} ${op === 'contains' ? 'CONTAINS' : op} needs a value: a number, or text in quotes`);
    return { kind: 'compare', columns, op, value };
  }

  /** `CUST-ID`, `AMOUNT(2)`, `CELL(1, 3)`: upper-cased, the spaces in a subscript dropped. */
  private name(): string {
    const match = /^[A-Za-z0-9][A-Za-z0-9_#@$-]*(\s*\(\s*\d+(\s*,\s*\d+)*\s*\))?/.exec(this.source.slice(this.at));
    if (!match) return '';
    this.at += match[0].length;
    return match[0].replace(/\s+/g, '').toUpperCase();
  }

  /** The columns a name stands for: the one headed so, or every occurrence of a table's field. */
  private resolve(name: string, start: number): number[] {
    const exact = this.columns.flatMap((column, index) => (column.label === name ? [index] : []));
    if (exact.length > 0) return exact;
    const every = this.columns.flatMap((column, index) => (column.item.name === name ? [index] : []));
    if (every.length > 0) return every;
    this.at = start;
    this.fail(`there is no field ${name} in this layout`);
  }

  private operator(): Operator | undefined {
    const symbol = /^(==|<>|¬=|!=|>=|<=|=|>|<)/.exec(this.source.slice(this.at));
    if (symbol) {
      this.at += symbol[0].length;
      return OPERATORS[symbol[0]];
    }
    const word = /^[A-Za-z]+/.exec(this.source.slice(this.at));
    const op = word ? OPERATORS[word[0].toUpperCase()] : undefined;
    if (op) this.at += word![0].length;
    return op;
  }

  private value(): Value | undefined {
    this.space();
    const quote = this.source[this.at];
    if (quote === "'" || quote === '"') {
      let text = '';
      let at = this.at + 1;
      for (;;) {
        if (at >= this.source.length) this.fail('a quoted value is not closed');
        const char = this.source[at]!;
        if (char === quote) {
          // A quote doubled is one quote, as in COBOL.
          if (this.source[at + 1] === quote) { text += quote; at += 2; continue; }
          break;
        }
        text += char;
        at++;
      }
      this.at = at + 1;
      return { text };
    }
    const number = /^[+-]?(\d+(\.\d*)?|\.\d+)(?![A-Za-z0-9_#@$-])/.exec(this.source.slice(this.at));
    if (!number) return undefined;
    this.at += number[0].length;
    return { text: number[0], number: normalise(number[0])! };
  }

  private keyword(word: string): boolean {
    this.space();
    const next = this.source.slice(this.at, this.at + word.length);
    if (next.toUpperCase() !== word || /[A-Za-z0-9_#@$-]/.test(this.source[this.at + word.length] ?? '')) return false;
    this.at += word.length;
    return true;
  }

  private symbol(symbol: string): boolean {
    this.space();
    if (!this.source.startsWith(symbol, this.at)) return false;
    // `!=` and `¬=` are operators, not a NOT in front of an `=`.
    if ((symbol === '!' || symbol === '¬') && this.source[this.at + 1] === '=') return false;
    this.at += symbol.length;
    return true;
  }

  private space(): void {
    while (this.at < this.source.length && /\s/.test(this.source[this.at]!)) this.at++;
  }

  private fail(why: string): never {
    throw new UserFacingError(
      `The filter cannot be read: ${why} (at character ${this.at + 1}).`,
      "A filter is comparisons joined with AND and OR, such as CUST-STATUS = 'A' AND CUST-BALANCE > 1000.",
    );
  }
}

function evaluate(node: Node, cells: readonly (Cell | undefined)[]): boolean {
  switch (node.kind) {
    case 'and': return evaluate(node.left, cells) && evaluate(node.right, cells);
    case 'or': return evaluate(node.left, cells) || evaluate(node.right, cells);
    case 'not': return !evaluate(node.node, cells);
    case 'compare':
      return node.columns.some((index) => {
        const cell = cells[index];
        return cell !== undefined && !cell.invalid && compare(cell.text, node.op, node.value);
      });
  }
}

function compare(text: string, op: Operator, value: Value): boolean {
  if (op === 'contains') return text.includes(value.text);
  let order: number;
  if (value.number !== undefined) {
    const number = normalise(text.trim());
    if (number === undefined) {
      // A float in exponent form is still a number, just not one to compare digit by digit.
      if (!/^[+-]?(\d+\.?\d*|\.\d+)e[+-]?\d+$/i.test(text.trim())) return false;
      order = Math.sign(Number(text) - Number(value.text));
    } else {
      order = compareDecimals(number, value.number);
    }
  } else {
    const left = text.replace(/ +$/, '');
    const right = value.text.replace(/ +$/, '');
    order = left < right ? -1 : left > right ? 1 : 0;
  }
  switch (op) {
    case '=': return order === 0;
    case '<>': return order !== 0;
    case '>': return order > 0;
    case '<': return order < 0;
    case '>=': return order >= 0;
    case '<=': return order <= 0;
  }
}

/**
 * A decimal as `-`, digits, `.`, digits, with no leading or trailing zeros
 * and no minus on zero — so two of them are equal exactly when their text is.
 * Undefined for anything else. Compared as text, not as a double: an
 * 18-digit packed field has more digits than a double keeps.
 */
function normalise(text: string): string | undefined {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match || (match[2] === '' && (match[3] ?? '') === '')) return undefined;
  const whole = match[2]!.replace(/^0+/, '') || '0';
  const fraction = (match[3] ?? '').replace(/0+$/, '');
  const body = fraction ? `${whole}.${fraction}` : whole;
  return match[1] === '-' && body !== '0' ? `-${body}` : body;
}

function compareDecimals(a: string, b: string): number {
  const negativeA = a.startsWith('-');
  const negativeB = b.startsWith('-');
  if (negativeA !== negativeB) return negativeA ? -1 : 1;
  const order = compareMagnitudes(negativeA ? a.slice(1) : a, negativeB ? b.slice(1) : b);
  return negativeA ? -order : order;
}

function compareMagnitudes(a: string, b: string): number {
  const [wholeA, fractionA = ''] = a.split('.');
  const [wholeB, fractionB = ''] = b.split('.');
  if (wholeA!.length !== wholeB!.length) return wholeA!.length < wholeB!.length ? -1 : 1;
  const width = Math.max(fractionA.length, fractionB.length);
  const left = wholeA + fractionA.padEnd(width, '0');
  const right = wholeB + fractionB.padEnd(width, '0');
  return left < right ? -1 : left > right ? 1 : 0;
}
