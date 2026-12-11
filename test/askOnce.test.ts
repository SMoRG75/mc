import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AskOnce, type AnswerStore } from '../src/core/askOnce';

/** A globalState that keeps what it is told, and how often it was asked. */
function store(initial: Record<string, unknown> = {}): AnswerStore & { values: Record<string, unknown> } {
  const values = { ...initial };
  return {
    values,
    get: (key) => values[key],
    update: async (key, value) => { values[key] = value; },
  };
}

test('asked until it is answered yes, and never after — in this session or the next', async () => {
  const kept = store();
  const answers = [false, true];
  let asked = 0;
  const ask = async (): Promise<boolean> => answers[asked++]!;

  const once = new AskOnce(kept, 'mq.warningAccepted', ask);
  assert.equal(await once.accepted(), false, 'cancelled: not accepted');
  assert.equal(kept.values['mq.warningAccepted'], undefined, 'and nothing kept');
  assert.equal(await once.accepted(), true, 'asked again, and accepted');
  assert.equal(await once.accepted(), true);
  assert.equal(asked, 2, 'not asked a third time');
  assert.equal(kept.values['mq.warningAccepted'], true);

  // The next session reads it from the store, and asks nothing.
  const next = new AskOnce(kept, 'mq.warningAccepted', async () => { throw new Error('asked again'); });
  assert.equal(await next.accepted(), true);
});

test('two panes opening on the world at once wait for one question', async () => {
  let asked = 0;
  let answer!: (yes: boolean) => void;
  const once = new AskOnce(store(), 'mq.warningAccepted', () => {
    asked += 1;
    return new Promise<boolean>((resolve) => { answer = resolve; });
  });
  const left = once.accepted();
  const right = once.accepted();
  answer(true);
  assert.deepEqual(await Promise.all([left, right]), [true, true]);
  assert.equal(asked, 1);
});

test('a question that fails is not taken as a yes, and is asked again', async () => {
  let asked = 0;
  const once = new AskOnce(store(), 'mq.warningAccepted', async () => {
    asked += 1;
    if (asked === 1) throw new Error('the dialog went away');
    return true;
  });
  await assert.rejects(once.accepted(), /went away/);
  assert.equal(await once.accepted(), true);
});
