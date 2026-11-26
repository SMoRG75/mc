import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asHistory, trimmed, withCommand } from '../src/shared/commandHistory';

test('a command goes last, once, and the oldest go past the limit', () => {
  let history: string[] = [];
  for (const line of ['cd SYS1.PROCLIB', 'tso LISTCAT', '  cd SYS1.PROCLIB  ', '/D T']) {
    history = withCommand(history, line, 3);
  }
  assert.deepEqual(history, ['tso LISTCAT', 'cd SYS1.PROCLIB', '/D T'], 'used again moves it to the end');
  assert.deepEqual(withCommand(history, 'refresh', 3), ['cd SYS1.PROCLIB', '/D T', 'refresh']);
});

test('history itself, and an empty line, are not kept', () => {
  assert.deepEqual(withCommand(['cd ..'], 'history', 25), ['cd ..']);
  assert.deepEqual(withCommand(['cd ..'], 'HISTORY clear', 25), ['cd ..']);
  assert.deepEqual(withCommand(['cd ..'], '   ', 25), ['cd ..']);
  assert.deepEqual(withCommand([], 'historyx', 25), ['historyx'], 'only the verb');
});

test('a size of 0 keeps nothing, and a smaller size drops the oldest', () => {
  assert.deepEqual(withCommand(['a', 'b'], 'c', 0), []);
  assert.deepEqual(trimmed(['a', 'b', 'c'], 2), ['b', 'c']);
  assert.deepEqual(trimmed(['a', 'b', 'c'], Infinity), ['a', 'b', 'c']);
});

test('whatever was stored, only lines come back', () => {
  assert.deepEqual(asHistory(['cd ..', 3, '', null, 'tso TIME']), ['cd ..', 'tso TIME']);
  assert.deepEqual(asHistory({ lines: ['x'] }), []);
  assert.deepEqual(asHistory(undefined), []);
});
