import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bodyLanguage, formatBody, formatJson, formatXml } from '../src/mq/formatters';
import { renderMessage, type BrowsedMessage, type MessageDescriptor } from '../src/mq/message';

test('JSON is indented two spaces a level, with empty objects and arrays kept whole', () => {
  assert.equal(
    formatJson('{"order":42,"lines":[{"sku":"A-1","qty":2}],"notes":[],"meta":{}}'),
    [
      '{',
      '  "order": 42,',
      '  "lines": [',
      '    {',
      '      "sku": "A-1",',
      '      "qty": 2',
      '    }',
      '  ],',
      '  "notes": [],',
      '  "meta": {}',
      '}',
    ].join('\n'),
  );
});

test('JSON keeps what JSON.stringify would change: long numbers, 1.0, duplicate keys, escapes', () => {
  const source = '{"id":12345678901234567890,"rate":1.0,"a":1,"a":2,"s":"x\\"y, {z}: [w]"}';
  assert.equal(
    formatJson(source),
    '{\n  "id": 12345678901234567890,\n  "rate": 1.0,\n  "a": 1,\n  "a": 2,\n  "s": "x\\"y, {z}: [w]"\n}',
  );
});

test('JSON that is already laid out comes out the same, and a BOM does not stop it', () => {
  const laid = '{\n  "a": [\n    1,\n    2\n  ]\n}';
  assert.equal(formatJson(laid), laid);
  assert.equal(formatJson(`﻿${laid}`), laid);
});

test('what is not JSON is not laid out', () => {
  assert.equal(formatJson('{"a":1'), undefined);
  assert.equal(formatJson('[INFO] started'), undefined);
});

test('XML gets an element to a line, and an element holding only text keeps it on its line', () => {
  assert.equal(
    formatXml('<?xml version="1.0"?><order id="42"><customer>Ann  Berg</customer><lines><line sku="A-1"/><line/></lines><empty></empty></order>'),
    [
      '<?xml version="1.0"?>',
      '<order id="42">',
      '  <customer>Ann  Berg</customer>',
      '  <lines>',
      '    <line sku="A-1"/>',
      '    <line/>',
      '  </lines>',
      '  <empty></empty>',
      '</order>',
    ].join('\n'),
  );
});

test('XML comments, CDATA, a DOCTYPE and a > inside an attribute come through whole', () => {
  assert.equal(
    formatXml('<!DOCTYPE a [<!ENTITY e "x">]><a b="1 > 0"><!-- <not/> a tag --><c><![CDATA[<raw> & </raw>]]></c></a>'),
    [
      '<!DOCTYPE a [<!ENTITY e "x">]>',
      '<a b="1 > 0">',
      '  <!-- <not/> a tag -->',
      '  <c><![CDATA[<raw> & </raw>]]></c>',
      '</a>',
    ].join('\n'),
  );
});

test('XML with tags that do not pair up, or no element at all, is not laid out', () => {
  assert.equal(formatXml('<a><b></a></b>'), undefined);
  assert.equal(formatXml('<a><b></b>'), undefined);
  assert.equal(formatXml('<a attr="never closed'), undefined);
  assert.equal(formatXml('just text'), undefined);
  assert.equal(formatXml('<!-- only a comment -->'), undefined);
});

test('a body is laid out as what it is, and plain text is left alone', () => {
  assert.equal(formatBody('{"a":1}', undefined)?.language, 'json');
  assert.equal(formatBody('  <a><b/></a>', undefined)?.language, 'xml');
  assert.equal(formatBody('order 42 for the dead-letter test', undefined), undefined);
  // Looks like JSON from its first character, but is not: shown as it came.
  assert.equal(formatBody('[INFO] started', undefined), undefined);
});

test("the RFH2's message domain wins over what the body starts with", () => {
  assert.equal(bodyLanguage('{"a":1}', 'xmlnsc'), 'xml');
  assert.equal(bodyLanguage('<a/>', 'JSON'), 'json');
  assert.equal(bodyLanguage('<map><elt name="a">1</elt></map>', 'jms_map'), 'xml');
  // A record whose first field happens to be '{' stays a record.
  assert.equal(bodyLanguage('{ACCT0001 ANN BERG', 'mrm'), undefined);
  assert.equal(bodyLanguage('<a/>', 'jms_bytes'), undefined);
  // A domain that names no language leaves it to the content.
  assert.equal(bodyLanguage('{"a":1}', 'jms_text'), 'json');
  assert.equal(bodyLanguage('<a/>', 'none'), 'xml');
  // Named JSON but is not: shown as it came, not guessed at as XML.
  assert.equal(formatBody('<a><b/></a>', 'json'), undefined);
});

function md(patch: Partial<MessageDescriptor> = {}): MessageDescriptor {
  return {
    msgId: Buffer.alloc(24), correlId: Buffer.alloc(24), format: 'MQSTR   ', encoding: 546, ccsid: 1208,
    persistence: 0, priority: 0, putDate: '20261209', putTime: '23000000', userId: 'mcapp',
    putApplName: 'test', putApplType: 6, replyToQ: '', replyToQMgr: '', msgType: 8, expiry: -1,
    backoutCount: 0, feedback: 0, ...patch,
  };
}

test('F3 lays out a JSON body and says so — unless asked not to, or the body was cut short', () => {
  const body = Buffer.from('{"order":42}', 'utf8');
  const message: BrowsedMessage = { position: 1, md: md(), length: body.length, head: body };
  const where = { qmgr: 'QM1', queue: 'DEV.QUEUE.1' };

  const page = renderMessage(where, message, body);
  assert.match(page, /Body, laid out as JSON/);
  assert.ok(page.endsWith('{\n  "order": 42\n}'));

  const raw = renderMessage(where, message, body, undefined, { layout: false });
  assert.doesNotMatch(raw, /laid out/);
  assert.ok(raw.endsWith('{"order":42}'));

  const longer: BrowsedMessage = { ...message, length: body.length + 100 };
  assert.ok(renderMessage(where, longer, body).endsWith('{"order":42}'));
});
