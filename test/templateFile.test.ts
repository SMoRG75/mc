import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCopybook } from '../src/core/copybook';
import type { TemplateSettings } from '../src/core/copybookModel';
import { readTemplateFile, withoutTemplate, writeTemplateFile } from '../src/core/templateFile';

/** Reference format, sequence numbers in 1-6 and a name in 73-80, as ISPF leaves it. */
const FIXED = [
  '000100 01  BATCH-REC.                                                    BATCHREC',
  '000200     05  REC-TYPE            PIC X.                                BATCHREC',
  '000300     05  AMOUNT              PIC 9(5).                             BATCHREC',
  '000400 01  TRAILER-REC.                                                  BATCHREC',
  '000500     05  REC-TYPE            PIC X.                                BATCHREC',
  '000600     05  REC-COUNT           PIC 9(5).                             BATCHREC',
].join('\n');

const FREE = '01 ORDER-REC.\n  05 STATUS PIC X.\n  05 AMOUNT PIC 9(3).\n';

const SETTINGS: TemplateSettings = {
  layout: 'BATCH-REC',
  layouts: {
    'BATCH-REC': { hidden: ['REC-TYPE'], filter: "AMOUNT > 100 AND REC-TYPE <> 'X'", identify: "REC-TYPE = 'D'" },
    'TRAILER-REC': { hidden: [], filter: '', identify: "REC-TYPE = 'T'" },
  },
};

test('a template is written in front of the copybook and read back as it was', () => {
  const text = writeTemplateFile('OPEN-ORDERS', SETTINGS, FIXED);
  assert.deepEqual(readTemplateFile(text), { name: 'OPEN-ORDERS', settings: SETTINGS });
  assert.equal(readTemplateFile(FIXED), undefined, 'a plain copybook carries none');
});

test('the file is still the copybook, in fixed format and in free', () => {
  for (const source of [FIXED, FREE]) {
    const text = writeTemplateFile('T', SETTINGS, source);
    assert.deepEqual(
      parseCopybook(text).map((l) => [l.name, l.size]),
      parseCopybook(source).map((l) => [l.name, l.size]),
    );
  }
});

test('every line of the template fits column 72, a long filter going on in *MC-+ lines', () => {
  const filter = `${Array.from({ length: 12 }, (_, i) => `AMOUNT <> ${i * 1000}`).join(' AND ')} OR REC-TYPE = 'A  B'`;
  const settings: TemplateSettings = { layout: 'BATCH-REC', layouts: { 'BATCH-REC': { hidden: [], filter, identify: '' } } };
  const text = writeTemplateFile('LONG', settings, FIXED);
  const ours = text.split('\n').filter((line) => line.includes('*MC') || line.includes('mc template'));
  assert.ok(ours.length > 4);
  for (const line of ours) {
    assert.ok(line.length <= 72, `${line.length}: ${line}`);
    assert.match(line, /^ {6}\*/);
    assert.doesNotMatch(line, / $/, 'no line ends in a blank a transfer could drop');
  }
  assert.equal(readTemplateFile(text)!.settings.layouts['BATCH-REC']!.filter, filter);
});

test('ISPF numbering in columns 1-6 or 73-80 does not get in the way', () => {
  const text = writeTemplateFile('NUM', SETTINGS, FIXED).split('\n').map((line, i) => {
    const number = String((i + 1) * 100).padStart(6, '0');
    return i % 2 === 0 ? `${number}${line.slice(6)}` : `${line.padEnd(72)}${number}00`;
  }).join('\n');
  assert.deepEqual(readTemplateFile(text)?.settings, SETTINGS);
});

test('writing again replaces the template the file had, and keeps its line ends', () => {
  const crlf = FIXED.replace(/\n/g, '\r\n');
  const once = writeTemplateFile('FIRST', SETTINGS, crlf);
  const twice = writeTemplateFile('SECOND', { layout: 'TRAILER-REC', layouts: {} }, once);
  assert.equal(readTemplateFile(twice)!.name, 'SECOND');
  assert.equal(twice.match(/\*MC-TEMPLATE/g)!.length, 1);
  assert.equal(twice.match(/mc template for Alt\+F3/g)!.length, 1);
  assert.equal(withoutTemplate(twice).replace(/\r/g, ''), FIXED);
  assert.ok(!/[^\r]\n/.test(twice), 'CRLF throughout');
});

test('many hidden fields are spread over lines', () => {
  const hidden = Array.from({ length: 40 }, (_, i) => `FIELD-NUMBER-${i}`);
  const settings: TemplateSettings = { layout: 'BATCH-REC', layouts: { 'BATCH-REC': { hidden, filter: '', identify: '' } } };
  const text = writeTemplateFile('WIDE', settings, FIXED);
  const hides = text.split('\n').filter((line) => line.includes('*MC-HIDE'));
  assert.ok(hides.length > 1 && hides.every((line) => line.length <= 72));
  assert.deepEqual(readTemplateFile(text)!.settings.layouts['BATCH-REC']!.hidden, hidden);
});
