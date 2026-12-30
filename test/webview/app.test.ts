import { press, receive, sent, settle } from './dom';
import '../../webview/index';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { EntryDto, ListingDto, PaneId, PaneLocation, TransferOptions } from '../../src/shared/protocol';

const defaults: TransferOptions = {
  mode: 'auto', codepage: 'IBM-277', longLines: 'abort', onConflict: 'ask', destination: '*',
};
const LEFT: PaneLocation = { kind: 'local', profile: '', path: '/left' };
const RIGHT: PaneLocation = { kind: 'ds', profile: 'TEST', path: 'USER.LIB' };

const row = (name: string, more: Partial<EntryDto> = {}): EntryDto => ({ id: name, name, kind: 'file', cells: { name }, ...more });

function list(pane: PaneId, entries: EntryDto[], more: Partial<ListingDto> = {}): void {
  receive({
    type: 'listing', pane,
    listing: {
      location: pane === 'left' ? LEFT : RIGHT, title: pane, entries, status: '', truncated: false,
      columns: [{ id: 'name', title: 'Name', width: 60 }, { id: 'size', title: 'Size', width: 40, align: 'right' }],
      capabilities: { write: true, delete: true, rename: true, create: true, submit: true },
      ...more,
    },
  });
}

const paneOf = (pane: PaneId) => document.querySelectorAll('.pane')[pane === 'left' ? 0 : 1]!;
const names = (pane: PaneId) =>
  [...paneOf(pane).querySelectorAll('.row')].map((r) => r.querySelector('.cell')!.textContent!.replace(/^\S+ /, ''));
const dialog = () => document.querySelector('.modal');
const lastSent = () => sent.at(-1);

beforeEach(() => {
  while (dialog()) (dialog()!.querySelector('[data-cancel]') as HTMLElement).click();
  receive({
    type: 'init', panes: { left: LEFT, right: RIGHT }, profiles: [], defaults, codepages: ['IBM-277', 'IBM-037'],
    skipDialog: false, favourites: [], commandHistory: [],
  });
  list('left', [row('a.txt'), row('b.txt'), row('c.txt')], { cursor: 'a.txt' });
  list('right', [row('X'), row('Y')], { cursor: 'X' });
  sent.length = 0;
});

test('F5 asks first, and copies what the dialog says', async () => {
  press('F5');
  await settle();
  assert.ok(dialog(), 'a dialog');
  assert.deepEqual(sent, []);
  (dialog()!.querySelector('select[name=codepage]') as HTMLSelectElement).value = 'IBM-037';
  (dialog()!.querySelector('button[type=submit]') as HTMLElement).click();
  await settle();
  assert.equal(dialog(), null);
  const copy = lastSent();
  assert.ok(copy?.type === 'copy');
  assert.deepEqual([copy.from, copy.entryIds, copy.options.codepage], ['left', ['a.txt'], 'IBM-037']);
});

test('Escape in the dialog copies nothing, and gives the keyboard back', async () => {
  press('F5');
  await settle();
  press('Escape');
  await settle();
  assert.equal(dialog(), null);
  press('ArrowDown');
  press('F3');
  assert.deepEqual(sent.map((m) => m.type), ['open']);
});

test('Shift+F5 never asks, and F5 does not with mc.transfer.skipDialog; F6 always does', async () => {
  press('Shift+F5');
  await settle();
  assert.deepEqual(lastSent(), { type: 'copy', from: 'left', entryIds: ['a.txt'], options: defaults });

  sent.length = 0;
  receive({ type: 'transferSettings', defaults: { ...defaults, codepage: 'IBM-037' }, codepages: [], skipDialog: true });
  press('F5');
  await settle();
  assert.equal(dialog(), null);
  assert.deepEqual(lastSent(), {
    type: 'copy', from: 'left', entryIds: ['a.txt'], options: { ...defaults, codepage: 'IBM-037' },
  });

  sent.length = 0;
  press('F6');
  await settle();
  assert.ok(dialog(), 'a move deletes, so it asks');
  assert.deepEqual(sent, []);
});

test('the marked rows are what F8 deletes, and the row under the cursor when none is marked', () => {
  press('F8');
  assert.deepEqual(lastSent(), { type: 'delete', pane: 'left', entryIds: ['a.txt'] });
  press('Insert');
  press('ArrowDown');
  press('Insert');
  press('F8');
  assert.deepEqual(lastSent(), { type: 'delete', pane: 'left', entryIds: ['a.txt', 'c.txt'] });
});

test('nothing is deleted, copied or opened from the .. row', async () => {
  press('Home');
  for (const key of ['F8', 'Shift+F5', 'F3', 'F4', 'F9', 'Shift+F6']) press(key);
  await settle();
  assert.deepEqual(sent.filter((m) => m.type !== 'cursor'), []);
  assert.equal(dialog(), null);
});

test('Tab moves the keyboard to the other pane', () => {
  press('Tab');
  press('F8');
  assert.deepEqual(lastSent(), { type: 'delete', pane: 'right', entryIds: ['X'] });
  press('Tab');
});

test('Ctrl+S narrows the list as it is typed, and Escape brings the rows back', () => {
  press('Ctrl+s');
  press('b');
  assert.deepEqual(names('left'), ['..', 'b.txt']);
  press('Escape');
  assert.deepEqual(names('left'), ['..', 'a.txt', 'b.txt', 'c.txt']);
});

test('a list that was cut off says so', () => {
  assert.equal(paneOf('left').querySelector('.badge'), null);
  list('left', [row('a.txt')], { truncated: true });
  assert.equal(paneOf('left').querySelector('.badge')?.textContent, 'truncated');
});

test('an error with no pane of its own is shown in the active one', () => {
  receive({ type: 'error', pane: null, message: 'It did not work', detail: 'why' });
  assert.equal(paneOf('left').querySelector('.pane-foot .error')?.textContent, 'It did not work');
  assert.equal(paneOf('right').querySelector('.pane-foot .error'), null);
});

test('a name with markup in it is shown, not run', async () => {
  const name = '<img src=x onerror=alert(1)>';
  list('left', [row(name)], { cursor: name });
  press('Shift+F6');
  await settle();
  assert.equal(document.querySelector('img'), null);
  assert.match(dialog()!.textContent!, /<img src=x/);
});
