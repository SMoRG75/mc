import './dom';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Dispatcher, SHORTCUTS, type Action } from '../../webview/keymap';

function dispatcher() {
  const ran: Action[] = [];
  return { ran, keys: new Dispatcher((action) => ran.push(action)) };
}

const event = (key: string, more: Partial<KeyboardEvent> = {}) => ({
  key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
  preventDefault: () => undefined, stopPropagation: () => undefined, ...more,
}) as KeyboardEvent;

test('a key that arrives both natively and from VS Code runs once', () => {
  const { ran, keys } = dispatcher();
  keys.fromEvent(event('F5'));
  keys.fromHost('F5');
  assert.deepEqual(ran, ['copy']);
  // Another key is another press, however soon.
  keys.fromHost('Shift+F5');
  assert.deepEqual(ran, ['copy', 'copyNoDialog']);
});

test('a key with no meaning here is left for VS Code', () => {
  const { ran, keys } = dispatcher();
  let prevented = false;
  keys.fromEvent(event('p', { ctrlKey: true, preventDefault: () => { prevented = true; } }));
  assert.deepEqual([ran, prevented], [[], false]);
});

test('every F-key F1 lists does something', () => {
  const listed = SHORTCUTS.flatMap((group) => group.rows.map(([keys]) => keys))
    .flatMap((keys) => keys.split(' · ')).filter((key) => /^(\w+\+)*F\d+$/.test(key));
  assert.ok(listed.length > 10);
  for (const key of listed) {
    const { ran, keys } = dispatcher();
    keys.fromHost(key);
    assert.equal(ran.length, 1, key);
  }
});
