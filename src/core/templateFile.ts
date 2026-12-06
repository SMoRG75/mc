import type { LayoutSettings, TemplateSettings } from './copybookModel';

/**
 * A template to share: the copybook with the template written in front of it
 * as comment lines.
 *
 *           * mc template for Alt+F3. The copybook follows the *MC- lines.
 *           *MC-TEMPLATE OPEN-ORDERS
 *           *MC-OPEN DETAIL-REC
 *           *MC-LAYOUT DETAIL-REC
 *           *MC-IDENTIFY REC-TYPE = 'D'
 *           *MC-FILTER STATUS = 'A' AND AMOUNT > 100
 *           *MC-HIDE FILLER
 *            01 HEADER-REC.
 *
 * File Manager keeps a template in a data set of its own, which is what makes
 * one something a team can use. This is the same thing in a form that needs
 * nothing but the copybook: a comment in column 7 is a comment to the
 * compiler and to `parseCopybook`, in fixed format and in free, so the file
 * is still the copybook. Every line stays within column 72, so it fits a
 * member of an FB 80 library with sequence numbers in 73-80 — and a line too
 * long goes on in `*MC-+` lines, cut where no blank would end a record and be
 * lost on the way down.
 */

const PREFIX = '      *';
/** Columns 8-72: what a comment line has for text. */
const ROOM = 65;
const INTRO = `${PREFIX} mc template for Alt+F3. The copybook follows the *MC- lines.`;

export interface TemplateFile {
  name: string;
  settings: TemplateSettings;
}

/** The template a copybook carries, if it carries one. */
export function readTemplateFile(source: string): TemplateFile | undefined {
  let name: string | undefined;
  let open = '';
  const layouts: Record<string, LayoutSettings> = {};
  let current: LayoutSettings | undefined;
  /** Where an `*MC-+` line goes on: the text of the filter or identification before it. */
  let last: { set: (text: string) => void; text: string } | undefined;

  for (const raw of source.replace(/\r/g, '').split('\n')) {
    const line = mcLine(raw);
    if (line === undefined) continue;
    const space = line.indexOf(' ');
    const keyword = (space < 0 ? line : line.slice(0, space)).toUpperCase();
    const rest = space < 0 ? '' : line.slice(space + 1);
    if (keyword === '+') {
      if (last) {
        last.text += rest;
        last.set(last.text);
      }
      continue;
    }
    last = undefined;
    switch (keyword) {
      case 'TEMPLATE':
        name = rest.trim();
        break;
      case 'OPEN':
        open = rest.trim();
        break;
      case 'LAYOUT':
        current = { hidden: [], filter: '', identify: '' };
        layouts[rest.trim()] = current;
        break;
      case 'HIDE':
        current?.hidden.push(...rest.split(/\s+/).filter(Boolean));
        break;
      case 'FILTER':
      case 'IDENTIFY': {
        const into = current;
        if (!into) break;
        const key = keyword === 'FILTER' ? 'filter' : 'identify';
        into[key] = rest;
        last = { set: (text) => { into[key] = text; }, text: rest };
        break;
      }
      default:
        // A keyword from a later mc: what this one knows is still read.
        break;
    }
  }
  if (!name) return undefined;
  for (const settings of Object.values(layouts)) {
    settings.filter = settings.filter.trim();
    settings.identify = settings.identify.trim();
  }
  return { name, settings: { layout: open || Object.keys(layouts)[0] || '', layouts } };
}

/** The copybook with this template in front of it, any template it had replaced. */
export function writeTemplateFile(name: string, settings: TemplateSettings, source: string): string {
  const lines = [INTRO, ...keyword('TEMPLATE', name), ...keyword('OPEN', settings.layout)];
  for (const [layout, wanted] of Object.entries(settings.layouts)) {
    lines.push(...keyword('LAYOUT', layout));
    if (wanted.identify) lines.push(...long('IDENTIFY', wanted.identify));
    if (wanted.filter) lines.push(...long('FILTER', wanted.filter));
    lines.push(...hide(wanted.hidden));
  }
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  return [...lines, ...withoutTemplate(source).replace(/\r/g, '').split('\n')].join(newline);
}

/** The copybook alone: the lines a template put in front of it taken out. */
export function withoutTemplate(source: string): string {
  return source.split('\n').filter((raw) => {
    const line = raw.replace(/\r$/, '');
    return mcLine(line) === undefined && line.slice(6, 72).trimEnd() !== INTRO.slice(6);
  }).join('\n');
}

/** The text of an `*MC-` line after the `*MC-`, or undefined for any other line. */
function mcLine(raw: string): string | undefined {
  // A line of ours has the * in column 7, which is a comment however the
  // copybook is written. ISPF may have numbered it since, in columns 1-6 or
  // in 73-80; neither is text.
  const match = /^(?:[ \d]{6}|\s*)\*MC-(.*)$/i.exec(raw.slice(0, 72));
  return match ? match[1]!.replace(/\s+$/, '') : undefined;
}

function keyword(word: string, text: string): string[] {
  return [`${PREFIX}MC-${word} ${text}`.slice(0, 72)];
}

/** A value as long as it is: the first line under its keyword, the rest in `*MC-+` lines. */
function long(word: string, text: string): string[] {
  const lines: string[] = [];
  let head = `MC-${word} `;
  let rest = text;
  while (rest.length > 0) {
    let cut = Math.min(rest.length, ROOM - head.length);
    // A record's trailing blanks do not survive every transfer: cut before them.
    if (cut < rest.length) {
      let back = cut;
      while (back > 1 && rest[back - 1] === ' ') back--;
      cut = back;
    }
    lines.push(`${PREFIX}${head}${rest.slice(0, cut)}`);
    rest = rest.slice(cut);
    head = 'MC-+ ';
  }
  return lines;
}

/** Labels to leave out, as many to a line as fit. */
function hide(labels: string[]): string[] {
  const lines: string[] = [];
  let line = '';
  for (const label of labels) {
    if (line && `MC-HIDE ${line} ${label}`.length > ROOM) {
      lines.push(`${PREFIX}MC-HIDE ${line}`);
      line = '';
    }
    line = line ? `${line} ${label}` : label;
  }
  if (line) lines.push(`${PREFIX}MC-HIDE ${line}`);
  return lines;
}
