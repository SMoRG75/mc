import { UserFacingError } from './errors';

/**
 * COBOL copybooks, read for the record layout they describe — Alt+F3.
 *
 * Only the DATA DIVISION's own grammar is understood, and only the part of it
 * that says where a field is and how its bytes are to be read: level numbers,
 * PICTURE, USAGE, OCCURS (with DEPENDING ON), REDEFINES, SIGN and SYNC.
 * VALUE clauses and 88-levels say what a program may do with a field, not
 * where it is, so they are read past. That is also what File Manager does with
 * a template: it compiles the copybook for its layout and nothing else.
 *
 * Everything here is pure, so the tests can feed it copybooks as strings.
 */

export type Usage =
  | 'display' | 'binary' | 'comp-1' | 'comp-2' | 'packed' | 'comp-5'
  | 'pointer' | 'index' | 'national' | 'display-1';

/** How an elementary item's bytes are turned into text. */
export type FieldType =
  /** Characters, in the EBCDIC page of the view: PIC X, A and edited pictures. */
  | 'alnum'
  /** Zoned decimal: one digit a byte, the sign in a zone or a byte of its own. */
  | 'zoned'
  /** Packed decimal, COMP-3: two digits a byte, the sign in the last nibble. */
  | 'packed'
  /** Big-endian two's complement (or unsigned): COMP, COMP-4, COMP-5, BINARY. */
  | 'binary'
  /** IBM hexadecimal floating point: COMP-1 and COMP-2. */
  | 'float'
  /** UTF-16, PIC N. */
  | 'national'
  /** Bytes with no reading but their hex: pointers, indexes, DBCS. */
  | 'hex';

export interface Item {
  level: number;
  /** Upper-cased, as COBOL compares names. `FILLER` when the source has none. */
  name: string;
  /** Source line of the entry, for error messages. */
  line: number;
  picture?: string;
  usage: Usage;
  /** Undefined on a group. */
  type?: FieldType;
  /** Digits in the picture; 0 for anything not numeric. */
  digits: number;
  /** Decimal places: digits after V, or what P moves the point by. */
  scale: number;
  signed: boolean;
  /** Where the sign of a zoned item is. Undefined means trailing, in the last zone. */
  sign?: { leading: boolean; separate: boolean };
  /** Bytes one occurrence takes — for a group, with every table at its largest. */
  size: number;
  /**
   * Bytes from the start of the record, with every table at its largest, for
   * the first occurrence. A record whose OCCURS DEPENDING ON counts are below
   * the maximum has what follows the table further forward; the decoder walks
   * the record for the real places, and this is what the headings show.
   */
  offset: number;
  occurs?: { min: number; max: number; dependingOn?: string };
  redefines?: string;
  sync: boolean;
  children: Item[];
}

/** One record description: an 01 (or 77), or the whole copybook when it has none. */
export interface Layout {
  name: string;
  root: Item;
  /** Largest length a record of this layout can have. */
  size: number;
  /** Whether any table in it varies with OCCURS DEPENDING ON. */
  variable: boolean;
}

/** One elementary item at one set of subscripts: a column of the table view. */
export interface Column {
  item: Item;
  /** One-based, outermost first; empty outside any table. */
  subscripts: number[];
  /** The name as the heading shows it, `AMOUNT(2)`. */
  label: string;
  /** With its groups, `AMOUNT(2) OF LINE OF ORDER-REC`, for the tooltip. */
  qualified: string;
  /** Bytes from the start of the record to this occurrence, every table at its largest. */
  offset: number;
}

/**
 * The layouts a copybook describes, one per 01-level.
 *
 * `fallbackName` names the record when the copybook starts below 01, the
 * common shape of a copybook meant to be copied under a program's own 01. The
 * member name is the natural choice, and what File Manager calls it too.
 */
export function parseCopybook(source: string, fallbackName = 'RECORD'): Layout[] {
  const entries = statements(tokenize(sourceText(source))).map(entry).filter((e): e is Item => e !== undefined);
  if (entries.length === 0) {
    throw new UserFacingError(
      'There is no record description in this copybook.',
      'Alt+F3 reads COBOL data descriptions: level numbers with a PICTURE or USAGE, '
      + 'such as `05 CUST-NAME PIC X(30).` Nothing in this file looks like one.',
    );
  }

  const roots: Item[] = [];
  let stack: Item[] = [];
  const first = entries[0]!;
  if (first.level !== 1 && first.level !== 77) {
    const synthetic = group(fallbackName.toUpperCase(), 1, first.line);
    roots.push(synthetic);
    stack = [synthetic];
  }

  for (const item of entries) {
    if (item.level === 1 || item.level === 77) {
      roots.push(item);
      stack = [item];
      continue;
    }
    // Nearest enclosing item with a lower level. COBOL wants the level to equal
    // an earlier sibling's, but a copybook that indents 05, 10, 07 is still
    // unambiguous about where the 07 belongs.
    while (stack.length > 1 && stack[stack.length - 1]!.level >= item.level) stack.pop();
    const parent = stack[stack.length - 1]!;
    if (parent.picture !== undefined) {
      throw syntax(item.line, `${parent.name} has a PICTURE, so it cannot have ${item.name} under it.`);
    }
    parent.children.push(item);
    stack.push(item);
  }

  return roots.map((root) => {
    resolve(root, undefined);
    place(root, 0);
    return { name: root.name, root, size: root.size, variable: hasDepending(root) };
  });
}

/** The elementary items in the order the record holds them, every table unrolled. */
export function columns(layout: Layout): Column[] {
  const out: Column[] = [];
  // `shift` is how far the occurrences of the tables around an item have moved
  // it from where its first occurrence is.
  const walk = (item: Item, subscripts: number[], path: string[], shift: number) => {
    const times = item.occurs?.max ?? 1;
    for (let i = 1; i <= times; i++) {
      const here = item.occurs ? [...subscripts, i] : subscripts;
      const moved = shift + (i - 1) * item.size;
      const label = here.length > 0 ? `${item.name}(${here.join(',')})` : item.name;
      if (item.children.length === 0) {
        out.push({ item, subscripts: here, label, qualified: [label, ...path].join(' OF '), offset: item.offset + moved });
      } else {
        for (const child of item.children) walk(child, here, [item.name, ...path], moved);
      }
    }
  };
  // The 01 itself is never a column: it is the whole record.
  for (const child of layout.root.children) walk(child, [], [layout.root.name], 0);
  if (layout.root.children.length === 0) walk(layout.root, [], [], 0);
  return out;
}

/** The short type code File Manager puts in a heading: AN, ZD, PD, BI, FP, NA, HX. */
export function typeCode(item: Item): string {
  switch (item.type) {
    case 'alnum': return 'AN';
    case 'zoned': return 'ZD';
    case 'packed': return 'PD';
    case 'binary': return 'BI';
    case 'float': return 'FP';
    case 'national': return 'NA';
    case 'hex': return 'HX';
    default: return '';
  }
}

/* ------------------------------------------------------------------ */
/* source text                                                         */
/* ------------------------------------------------------------------ */

interface Line { text: string; line: number; continued: boolean }

/**
 * The program text of each line, without sequence numbers and comments.
 *
 * Copybooks come in reference format — sequence area in columns 1-6, an
 * indicator in 7, code in 8-72, anything after that ignored — and, from a PC,
 * often without the margins at all. The file is taken as reference format when
 * every line fits it: columns 1-6 blank or one unbroken word, column 7 one of
 * the indicators. A free-format line starts its level number in the first six
 * columns and breaks that rule at once.
 */
function sourceText(source: string): Line[] {
  const raw = source.replace(/\r/g, '').split('\n');
  const fixed = raw.every((line) => {
    if (line.trim() === '') return true;
    const sequence = line.slice(0, 6);
    if (!/^(\s*|\S+\s*)$/.test(sequence)) return false;
    return line.length < 7 || ' *-/Dd'.includes(line[6]!);
  });

  const out: Line[] = [];
  raw.forEach((line, index) => {
    let text: string;
    let continued = false;
    if (fixed) {
      const indicator = line[6] ?? ' ';
      if (indicator === '*' || indicator === '/' || indicator === 'D' || indicator === 'd') return;
      continued = indicator === '-';
      text = line.slice(7, 72);
    } else {
      if (/^\s*\*/.test(line)) return;
      text = line;
    }
    // A floating comment, which both formats allow.
    const comment = floatingComment(text);
    if (comment >= 0) text = text.slice(0, comment);
    out.push({ text, line: index + 1, continued });
  });
  return out;
}

/** Where `*>` starts a comment, outside a literal; -1 when it does not. */
function floatingComment(text: string): number {
  let quote = '';
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '*' && text[at + 1] === '>') {
      return at;
    }
  }
  return -1;
}

interface Token { text: string; line: number; quoted: boolean; ends: boolean }

/**
 * Words, literals and the periods that end entries.
 *
 * A period ends an entry only when a space or the end follows it: `9(5).99`
 * is one picture with a decimal point in it. Commas and semicolons are
 * separators on the same terms, which keeps `ZZ,ZZ9` whole.
 */
function tokenize(lines: Line[]): Token[] {
  const tokens: Token[] = [];
  // A literal continued onto the next line resumes after the quote that line
  // starts with. The VALUE it belongs to is read past anyway; joining the two
  // halves only keeps the quotes balanced for what follows.
  let text = '';
  const lineAt: number[] = [];
  for (const { text: part, line, continued } of lines) {
    let piece = part;
    if (continued) {
      piece = piece.replace(/^\s*["']/, '');
      text = text.replace(/[ \t]+$/, '');
    } else {
      text += '\n';
      lineAt.push(line);
    }
    // Remember which line each character came from, cheaply: one entry per
    // newline, and a character's line is that of the last newline before it.
    text += piece;
  }

  let line = 0;
  let at = 0;
  const flush = (word: string, quoted: boolean) => {
    let value = word;
    let ends = false;
    if (!quoted && value.endsWith('.') && value.length > 0) {
      value = value.slice(0, -1);
      ends = true;
    }
    if (value !== '' || quoted) tokens.push({ text: value, line: lineAt[line - 1] ?? 1, quoted, ends });
    else if (ends && tokens.length > 0) tokens[tokens.length - 1]!.ends = true;
  };

  while (at < text.length) {
    const char = text[at]!;
    if (char === '\n') { line++; at++; continue; }
    if (/\s/.test(char)) { at++; continue; }
    if ((char === ',' || char === ';') && (at + 1 >= text.length || /\s/.test(text[at + 1]!))) { at++; continue; }
    if (char === '"' || char === "'") {
      let end = at + 1;
      while (end < text.length) {
        if (text[end] === char) {
          if (text[end + 1] === char) { end += 2; continue; }
          break;
        }
        end++;
      }
      const value = text.slice(at + 1, end);
      at = end + 1;
      tokens.push({ text: value, line: lineAt[line - 1] ?? 1, quoted: true, ends: false });
      if (text[at] === '.' && (at + 1 >= text.length || /\s/.test(text[at + 1]!))) {
        tokens[tokens.length - 1]!.ends = true;
        at++;
      }
      continue;
    }
    let end = at;
    while (end < text.length && !/\s/.test(text[end]!)) {
      // A separator comma stops the word; an edit comma inside a picture does not.
      if ((text[end] === ',' || text[end] === ';') && (end + 1 >= text.length || /\s/.test(text[end + 1]!))) break;
      if (text[end] === '"' || text[end] === "'") break;
      end++;
    }
    flush(text.slice(at, end), false);
    at = end;
  }
  return tokens;
}

/** Tokens grouped into entries, each ended by its period. */
function statements(tokens: Token[]): Token[][] {
  const out: Token[][] = [];
  let current: Token[] = [];
  for (const token of tokens) {
    // Compiler-directing statements that need no period, and are not data.
    if (current.length === 0 && !token.quoted && /^(EJECT|SKIP[123])$/i.test(token.text)) {
      continue;
    }
    current.push(token);
    if (token.ends) {
      out.push(current);
      current = [];
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

/* ------------------------------------------------------------------ */
/* entries                                                             */
/* ------------------------------------------------------------------ */

const USAGES: Record<string, Usage> = {
  DISPLAY: 'display',
  'DISPLAY-1': 'display-1',
  NATIONAL: 'national',
  BINARY: 'binary',
  COMP: 'binary',
  'COMP-4': 'binary',
  COMPUTATIONAL: 'binary',
  'COMPUTATIONAL-4': 'binary',
  'COMP-5': 'comp-5',
  'COMPUTATIONAL-5': 'comp-5',
  'COMP-1': 'comp-1',
  'COMPUTATIONAL-1': 'comp-1',
  'COMP-2': 'comp-2',
  'COMPUTATIONAL-2': 'comp-2',
  'COMP-3': 'packed',
  'COMPUTATIONAL-3': 'packed',
  'PACKED-DECIMAL': 'packed',
  POINTER: 'pointer',
  'PROCEDURE-POINTER': 'pointer',
  'FUNCTION-POINTER': 'pointer',
  INDEX: 'index',
};

/** Words that start a clause, so a VALUE's literals stop at them. */
const CLAUSES = new Set([
  'PIC', 'PICTURE', 'USAGE', 'OCCURS', 'REDEFINES', 'SIGN', 'LEADING', 'TRAILING', 'SYNC',
  'SYNCHRONIZED', 'JUST', 'JUSTIFIED', 'BLANK', 'VALUE', 'VALUES', 'GLOBAL', 'EXTERNAL',
  'IS', ...Object.keys(USAGES),
]);

interface Parsed extends Item {
  /** USAGE and SIGN as written, before a group's are handed down. */
  ownUsage?: Usage;
  ownSign?: { leading: boolean; separate: boolean };
}

function group(name: string, level: number, line: number): Parsed {
  return {
    level, name, line, usage: 'display', digits: 0, scale: 0, signed: false,
    size: 0, offset: 0, sync: false, children: [],
  };
}

/** One data description entry, or undefined for those that describe no storage. */
function entry(tokens: Token[]): Item | undefined {
  const first = tokens[0]!;
  if (first.quoted || !/^\d{1,2}$/.test(first.text)) {
    if (/^COPY$/i.test(first.text)) {
      throw syntax(first.line, `This copybook copies another one (COPY ${tokens[1]?.text ?? ''}).`,
        'A nested COPY is not followed: copy the text of that copybook into this one, '
        + 'or view the data with a copybook that has it expanded.');
    }
    throw syntax(first.line, `Expected a level number, found '${first.text}'.`,
      'Alt+F3 reads data descriptions only — a copybook, not a program.');
  }
  const level = Number(first.text);
  // 88 is a condition name, 66 a RENAMES: neither takes room in the record.
  if (level === 88 || level === 66) return undefined;
  if (!(level >= 1 && level <= 49) && level !== 77) {
    throw syntax(first.line, `${first.text} is not a level number.`);
  }

  let at = 1;
  const word = (offset = 0) => tokens[at + offset]?.text.toUpperCase();
  let name = 'FILLER';
  const candidate = tokens[at];
  if (candidate && !candidate.quoted && !CLAUSES.has(candidate.text.toUpperCase())) {
    name = candidate.text.toUpperCase();
    at++;
  }
  const item: Parsed = group(name, level, first.line);

  while (at < tokens.length) {
    const token = tokens[at]!;
    const upper = token.text.toUpperCase();
    if (token.quoted) { at++; continue; }

    if (upper === 'PIC' || upper === 'PICTURE') {
      at++;
      if (word() === 'IS') at++;
      const picture = tokens[at];
      if (!picture) throw syntax(token.line, `${name} has PICTURE with nothing after it.`);
      item.picture = picture.text.toUpperCase();
      at++;
    } else if (upper === 'USAGE') {
      at++;
      if (word() === 'IS') at++;
      const usage = USAGES[word() ?? ''];
      if (!usage) throw syntax(token.line, `${name} has a USAGE this view does not know: ${tokens[at]?.text ?? '(none)'}.`);
      item.ownUsage = usage;
      at++;
    } else if (USAGES[upper]) {
      item.ownUsage = USAGES[upper];
      at++;
    } else if (upper === 'REDEFINES') {
      item.redefines = word(1);
      at += 2;
    } else if (upper === 'OCCURS') {
      at++;
      const min = Number(word());
      if (!Number.isInteger(min)) throw syntax(token.line, `${name} has OCCURS without a number.`);
      at++;
      let max = min;
      if (word() === 'TO') {
        max = Number(word(1));
        if (!Number.isInteger(max)) throw syntax(token.line, `${name} has OCCURS ${min} TO without a number.`);
        at += 2;
      }
      if (word() === 'TIMES') at++;
      let dependingOn: string | undefined;
      if (word() === 'DEPENDING') {
        at++;
        if (word() === 'ON') at++;
        dependingOn = word();
        at++;
      }
      // KEY and INDEXED BY name things for the program; skip to the next clause.
      while (at < tokens.length && /^(ASCENDING|DESCENDING|KEY|IS|INDEXED|BY)$/.test(word() ?? '')) {
        const keyword = word();
        at++;
        if (keyword === 'KEY' || keyword === 'BY') {
          if (word() === 'IS') at++;
          while (at < tokens.length && !CLAUSES.has(word() ?? '') && !/^(ASCENDING|DESCENDING|INDEXED)$/.test(word() ?? '')) at++;
        }
      }
      item.occurs = dependingOn ? { min, max, dependingOn } : { min: max, max };
    } else if (upper === 'SIGN' || upper === 'LEADING' || upper === 'TRAILING') {
      if (upper === 'SIGN') at++;
      if (word() === 'IS') at++;
      const leading = word() === 'LEADING';
      at++;
      let separate = false;
      if (word() === 'SEPARATE') {
        separate = true;
        at++;
        if (word() === 'CHARACTER') at++;
      }
      item.ownSign = { leading, separate };
    } else if (upper === 'SYNC' || upper === 'SYNCHRONIZED') {
      item.sync = true;
      at++;
      if (word() === 'LEFT' || word() === 'RIGHT') at++;
    } else if (upper === 'JUST' || upper === 'JUSTIFIED') {
      at++;
      if (word() === 'RIGHT') at++;
    } else if (upper === 'BLANK') {
      at += word(1) === 'WHEN' ? 3 : 2;
    } else if (upper === 'VALUE' || upper === 'VALUES') {
      at++;
      // Literals, figurative constants, ALL, THRU ranges: whatever comes before
      // the next clause. Quoted ones are skipped by the check at the top.
      while (at < tokens.length && (tokens[at]!.quoted || !CLAUSES.has(word() ?? '') || word() === 'IS')) at++;
    } else if (upper === 'GLOBAL' || upper === 'EXTERNAL' || upper === 'IS') {
      at++;
    } else if (upper === 'RENAMES') {
      return undefined;
    } else {
      throw syntax(token.line, `${name}: '${token.text}' is not a clause this view knows.`);
    }
  }
  return item;
}

/**
 * Hands USAGE and SIGN down from groups, and works out each elementary item's
 * type and size. A group's USAGE is its members' default, which is how a
 * `05 AMOUNTS COMP-3.` group with bare PICs under it is written.
 */
function resolve(item: Parsed, parent: Parsed | undefined): void {
  item.usage = item.ownUsage ?? parent?.usage ?? 'display';
  item.sign = item.ownSign ?? parent?.sign;
  if (item.children.length > 0) {
    if (item.picture) throw syntax(item.line, `${item.name} is a group and cannot have a PICTURE.`);
    for (const child of item.children) resolve(child as Parsed, item);
    return;
  }
  elementary(item);
}

function elementary(item: Parsed): void {
  switch (item.usage) {
    case 'comp-1': item.type = 'float'; item.size = 4; return;
    case 'comp-2': item.type = 'float'; item.size = 8; return;
    case 'pointer':
    case 'index': item.type = 'hex'; item.size = 4; return;
  }
  if (!item.picture) {
    throw syntax(item.line, `${item.name} has no PICTURE.`,
      'Every elementary item needs one, unless it is COMP-1, COMP-2, POINTER or INDEX.');
  }
  const pic = picture(item.picture, item.line);
  item.digits = pic.digits;
  item.scale = pic.scale;
  item.signed = pic.signed;

  if (pic.category === 'national') { item.type = 'national'; item.size = pic.positions * 2; return; }
  if (pic.category === 'dbcs') { item.type = 'hex'; item.size = pic.positions * 2; return; }
  if (pic.category !== 'numeric') {
    // Alphanumeric and edited pictures are characters on the record, whatever
    // the edit symbols made them look like.
    if (item.usage !== 'display' && item.usage !== 'display-1') {
      throw syntax(item.line, `${item.name}: PIC ${item.picture} cannot be ${item.usage.toUpperCase()}.`);
    }
    item.type = 'alnum';
    item.size = pic.positions;
    return;
  }

  switch (item.usage) {
    case 'packed':
      item.type = 'packed';
      item.size = Math.floor(pic.digits / 2) + 1;
      return;
    case 'binary':
    case 'comp-5':
      item.type = 'binary';
      item.size = pic.digits <= 4 ? 2 : pic.digits <= 9 ? 4 : 8;
      return;
    case 'national':
      item.type = 'national';
      item.size = pic.digits * 2;
      return;
    default:
      item.type = 'zoned';
      item.size = pic.digits + (item.signed && item.sign?.separate ? 1 : 0);
  }
}

interface Picture {
  category: 'alnum' | 'numeric' | 'edited' | 'national' | 'dbcs';
  /** Character positions the picture takes. */
  positions: number;
  digits: number;
  scale: number;
  signed: boolean;
}

/** Reads a PICTURE string: `S9(7)V99`, `X(30)`, `ZZ,ZZ9.99-`, `9(3)PPP`. */
export function picture(text: string, line = 0): Picture {
  const expanded = text.toUpperCase().replace(/(.)\((\d+)\)/g, (_, char: string, count: string) => {
    const times = Number(count);
    if (times > 1_000_000) throw syntax(line, `PIC ${text} repeats a symbol ${count} times.`);
    return char.repeat(times);
  });
  if (/[()]/.test(expanded)) throw syntax(line, `PIC ${text} is not a picture this view can read.`);

  const has = (chars: string) => [...expanded].some((char) => chars.includes(char));
  const signed = expanded.startsWith('S');
  if (has('N')) return { category: 'national', positions: count(expanded, 'N'), digits: 0, scale: 0, signed: false };
  if (has('G')) return { category: 'dbcs', positions: count(expanded, 'GB'), digits: 0, scale: 0, signed: false };

  const nines = count(expanded, '9');
  const edits = has('XAZ*.,+-B0/$CRDBE');
  // CR and DB are two letters but one symbol each; both letters take a position.
  const positions = [...expanded].filter((char) => char !== 'V' && char !== 'P' && char !== 'S').length;
  if (has('XA')) return { category: 'alnum', positions, digits: 0, scale: 0, signed: false };
  if (edits) return { category: 'edited', positions, digits: nines, scale: 0, signed: false };

  if (!/^S?[9VP]+$/.test(expanded)) throw syntax(line, `PIC ${text} is not a picture this view can read.`);
  const point = expanded.indexOf('V');
  const afterPoint = point < 0 ? 0 : count(expanded.slice(point), '9');
  const firstNine = expanded.indexOf('9');
  const lastNine = expanded.lastIndexOf('9');
  const leadingP = count(expanded.slice(0, Math.max(firstNine, 0)), 'P');
  const trailingP = lastNine < 0 ? 0 : count(expanded.slice(lastNine), 'P');
  // P is a digit position that is never stored: before the digits it pushes
  // them to the right of the point, after them it adds zeros on the left of it.
  const scale = leadingP > 0 ? leadingP + nines : trailingP > 0 ? -trailingP : afterPoint;
  return { category: 'numeric', positions: nines, digits: nines, scale, signed };
}

function count(text: string, chars: string): number {
  let n = 0;
  for (const char of text) if (chars.includes(char)) n++;
  return n;
}

/**
 * Offsets and group sizes, every table at its largest.
 *
 * REDEFINES starts where the item it redefines starts, and takes no room of
 * its own beyond what it sticks out past that. SYNC puts a binary item on its
 * natural boundary — counted from the record's start, as the compiler does for
 * an 01.
 */
function place(item: Item, offset: number): number {
  item.offset = offset;
  if (item.children.length === 0) return item.size * (item.occurs?.max ?? 1);

  let cursor = offset;
  let end = offset;
  const starts = new Map<string, number>();
  for (const child of item.children) {
    let start = cursor;
    if (child.redefines) {
      const target = starts.get(child.redefines);
      if (target === undefined) {
        throw syntax(child.line, `${child.name} redefines ${child.redefines}, which is not an earlier item at its level.`);
      }
      start = target;
    } else if (child.sync && child.children.length === 0) {
      start = aligned(start, boundary(child));
    }
    const size = place(child, start);
    starts.set(child.name, start);
    if (!child.redefines) cursor = start + size;
    end = Math.max(end, start + size);
  }
  item.size = end - offset;
  return item.size * (item.occurs?.max ?? 1);
}

function hasDepending(item: Item): boolean {
  return item.occurs?.dependingOn !== undefined || item.children.some(hasDepending);
}

/** The boundary SYNC puts an item on. */
export function boundary(item: Item): number {
  if (item.type === 'binary' || item.type === 'float' || item.usage === 'pointer' || item.usage === 'index') {
    return item.size >= 8 ? 8 : item.size;
  }
  return 1;
}

export function aligned(offset: number, to: number): number {
  return to > 1 ? Math.ceil(offset / to) * to : offset;
}

function syntax(line: number, message: string, detail?: string): UserFacingError {
  return new UserFacingError(line > 0 ? `Copybook line ${line}: ${message}` : message, detail);
}
