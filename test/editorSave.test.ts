import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type * as vscode from 'vscode';
import { EditorBridge } from '../src/core/editorBridge';
import { ProviderRegistry } from '../src/core/provider';
import type { PaneLocation, TransferOptions } from '../src/shared/protocol';
import { documentHasChanged, stub } from './support/vscode';
import { fakeZosmf, inPage, type FakeZosmf } from './support/zosmf';

const USS: PaneLocation = { kind: 'uss', profile: 'p', path: '/u/me' };
const LIB: PaneLocation = { kind: 'ds', profile: 'p', path: 'USER.LIB' };

beforeEach(() => stub.reset());

/** An editor window on `host`: F4, typing and Ctrl+S, with a document as VS Code keeps one. */
function editor(host: FakeZosmf) {
  const providers = new ProviderRegistry();
  providers.register(host.uss);
  providers.register(host.ds);
  const options: TransferOptions = {
    mode: 'auto', codepage: 'IBM-277', longLines: 'abort', onConflict: 'ask', destination: '*',
  };
  const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
  const bridge = EditorBridge.register(
    context, providers, () => ({ ...options }), { codepage: () => 'IBM-277', recordLength: () => 80 }, () => ['.zip'],
  );
  // The SDK gives converted text the line breaks of the machine it runs on.
  const read = async (uri: vscode.Uri) => Buffer.from(await bridge.readFile(uri)).toString('utf8').replace(/\r\n/g, '\n');
  const open = async (loc: PaneLocation, name: string) => {
    const id = loc.kind === 'uss' ? `${loc.path}/${name}` : `${loc.path}(${name})`;
    const uri = EditorBridge.uri(loc, id, name, 'edit');
    const document = { uri, isDirty: false, text: '', getText() { return this.text; } };
    document.text = await read(uri);
    stub.documents.push(document as never);
    return {
      document,
      type(text: string) { document.text = text; document.isDirty = true; documentHasChanged(document as never); },
      async save() {
        await bridge.writeFile(uri, Buffer.from(document.text, 'utf8'));
        document.isDirty = false;
        documentHasChanged(document as never);
      },
      /** Somebody reads the file; VS Code itself does, and then shows it, when it reloads. */
      read: () => read(uri),
      async reload() {
        document.text = await read(uri);
        document.isDirty = false;
        documentHasChanged(document as never);
      },
    };
  };
  return { open, options, bridge };
}

const uploads = (host: FakeZosmf) => host.requests
  .filter((r) => r.method === 'PUT' && !String(r.headers['content-type']).includes('json'));

/* ------------------------------------------------------------------ */
/* the file's own code set                                             */
/* ------------------------------------------------------------------ */

const cases: { name: string; tag?: string; before: Buffer; after: Buffer; tagAfter: string }[] = [
  { name: 'latin', tag: 'ISO8859-1', before: Buffer.from('blå\n', 'latin1'), after: Buffer.from('blå grød\n', 'latin1'), tagAfter: 'ISO8859-1' },
  { name: 'utf8', tag: 'UTF-8', before: Buffer.from('blå\n'), after: Buffer.from('blå grød\n'), tagAfter: 'UTF-8' },
  { name: 'ebcdic', tag: 'IBM-1047', before: inPage('IBM-1047', 'blå\n'), after: inPage('IBM-1047', 'blå grød\n'), tagAfter: 'IBM-1047' },
  { name: 'untagged', before: inPage('IBM-277', 'blå\n'), after: inPage('IBM-277', 'blå grød\n'), tagAfter: 'IBM-277' },
  { name: 'bytes', tag: 'binary', before: Buffer.from('blå\n'), after: Buffer.from('blå grød\n'), tagAfter: 'binary' },
  { name: 'tagged.zip', tag: 'UTF-8', before: Buffer.from('blå\n'), after: Buffer.from('blå grød\n'), tagAfter: 'UTF-8' },
];

for (const { name, tag, before, after, tagAfter } of cases) {
  test(`Ctrl+S keeps the code set of a file tagged ${tag ?? 'nothing'} (${name})`, async () => {
    const host = await fakeZosmf({ uss: { [name]: { bytes: before, tag } } });
    try {
      const file = await editor(host).open(USS, name);
      assert.equal(file.document.text, 'blå\n', 'shown with its characters');
      file.type('blå grød\n');
      await file.save();
      assert.deepEqual(host.files[name], { bytes: after, tag: tagAfter });
      file.type('blå\n');
      await file.save();
      assert.deepEqual(host.files[name]!.bytes, before, 'and on the next save');
      assert.deepEqual(stub.warnings, []);
    } finally {
      host.close();
    }
  });
}

test('a character the code set does not have stops the save, and the file stays', async () => {
  const bytes = Buffer.from('blå\n', 'latin1');
  const host = await fakeZosmf({ uss: { latin: { bytes, tag: 'ISO8859-1' } } });
  try {
    const file = await editor(host).open(USS, 'latin');
    file.type('5 €\n');
    await assert.rejects(file.save(), /'€' in line 1 does not exist in ISO8859-1/);
    assert.deepEqual(host.files.latin, { bytes, tag: 'ISO8859-1' });
  } finally {
    host.close();
  }
});

test('a file whose tag is unknown, or one mc cannot write, is not saved', async () => {
  const host = await fakeZosmf({ uss: { odd: { bytes: inPage('IBM-277', 'x'), tag: 'TIS-620' }, silent: { bytes: inPage('IBM-277', 'x') } } });
  try {
    const { open } = editor(host);
    const odd = await open(USS, 'odd');
    odd.type('y');
    await assert.rejects(odd.save(), /tagged TIS-620, which mc cannot write/);
    host.behaviour.tags = false;
    const silent = await open(USS, 'silent');
    silent.type('y');
    await assert.rejects(silent.save(), /did not say which code set/);
    assert.equal(uploads(host).length, 0);
  } finally {
    host.close();
  }
});

test('a member goes back in the code page it was opened in, though F5 has changed the default', async () => {
  const host = await fakeZosmf({ members: { A: { bytes: inPage('IBM-277', 'blå\n') } } });
  try {
    const { open, options } = editor(host);
    const file = await open(LIB, 'A');
    options.codepage = 'IBM-037';
    file.type('blå grød\n');
    await file.save();
    assert.deepEqual(host.members.A!.bytes, inPage('IBM-277', 'blå grød\n'));
  } finally {
    host.close();
  }
});

/* ------------------------------------------------------------------ */
/* somebody else's changes                                             */
/* ------------------------------------------------------------------ */

const worlds: [string, PaneLocation, (host: FakeZosmf) => Record<string, { bytes: Buffer }>][] = [
  ['a member', LIB, (host) => host.members],
  ['a USS file', USS, (host) => host.files],
];
const page = (text: string) => inPage('IBM-277', text);

for (const [what, loc, store] of worlds) {
  for (const etags of [true, false]) {
    const how = `${what}${etags ? '' : ', on a server without ETags'}`;
    const start = async () => {
      const host = await fakeZosmf({ members: { A: { bytes: page('one\n') } }, uss: { A: { bytes: page('one\n') } } });
      host.behaviour.etags = etags;
      const window = editor(host);
      return { host, window, file: await window.open(loc, 'A'), files: store(host) };
    };

    test(`Ctrl+S does not replace somebody else's change unasked: ${how}`, async () => {
      const { host, file, files } = await start();
      try {
        files.A!.bytes = page('theirs\n');
        file.type('mine\n');
        await assert.rejects(file.save(), /Not saved\. A was changed on p after you opened it/);
        assert.deepEqual(files.A!.bytes, page('theirs\n'));
        assert.deepEqual(stub.warnings.map((w) => w.choices), [['Compare', 'Overwrite']]);

        stub.answer = async () => 'Overwrite';
        await file.save();
        assert.deepEqual(files.A!.bytes, page('mine\n'));
        file.type('mine again\n');
        await file.save();
        assert.deepEqual(files.A!.bytes, page('mine again\n'));
        assert.equal(stub.warnings.length, 2, 'the next save goes on top of ours');
      } finally {
        host.close();
      }
    });

    test(`a file that went, or is there already as typed, is told apart: ${how}`, async () => {
      const { host, file, files } = await start();
      try {
        files.A!.bytes = page('same\n');
        file.type('same\n');
        await file.save();
        assert.deepEqual(stub.warnings, [], 'nothing to replace');

        delete files.A;
        file.type('mine\n');
        await assert.rejects(file.save(), /is no longer on p/);
        assert.equal(files.A, undefined);
        stub.answer = async () => 'Save Anyway';
        await file.save();
        assert.deepEqual(files.A!.bytes, page('mine\n'));
      } finally {
        host.close();
      }
    });

    test(`only the version the document shows counts as the one edited: ${how}`, async () => {
      const { host, file, files } = await start();
      try {
        file.type('mine\n');
        files.A!.bytes = page('theirs\n');
        assert.equal(await file.read(), 'theirs\n', 'read by something else than the document');
        await assert.rejects(file.save(), /was changed on p/);

        await file.reload();
        file.type('theirs and mine\n');
        await file.save();
        assert.deepEqual(files.A!.bytes, page('theirs and mine\n'));
        assert.equal(stub.warnings.length, 1);
      } finally {
        host.close();
      }
    });

    test(`after a window reload mc asks, as it no longer knows the version: ${how}`, async () => {
      const { host, file, files } = await start();
      try {
        file.type('mine\n');
        const { bridge } = editor(host);
        const save = () => bridge.writeFile(file.document.uri, Buffer.from(file.document.text));
        await assert.rejects(save(), /may have been changed on p/);
        assert.deepEqual(files.A!.bytes, page('one\n'));
        stub.answer = async () => 'Overwrite';
        await save();
        assert.deepEqual(files.A!.bytes, page('mine\n'));
      } finally {
        host.close();
      }
    });
  }

  test(`a change that arrives between the question and the answer is asked about too: ${what}`, async () => {
    const host = await fakeZosmf({ members: { A: { bytes: page('one\n') } }, uss: { A: { bytes: page('one\n') } } });
    try {
      const file = await editor(host).open(loc, 'A');
      const files = store(host);
      let changes = 0;
      host.behaviour.beforeWrite = () => { if (++changes <= 2) files.A!.bytes = page(`theirs ${changes}\n`); };
      stub.answer = async () => 'Overwrite';
      file.type('mine\n');
      await file.save();
      assert.equal(stub.warnings.length, 2);
      assert.deepEqual(files.A!.bytes, page('mine\n'));
    } finally {
      host.close();
    }
  });
}

test('Compare shows the two versions, and saves nothing', async () => {
  const host = await fakeZosmf({ members: { A: { bytes: page('one\n') } } });
  try {
    const file = await editor(host).open(LIB, 'A');
    host.members.A!.bytes = page('theirs\n');
    stub.answer = async () => 'Compare';
    file.type('mine\n');
    await assert.rejects(file.save(), /Not saved/);
    const [command, theirs, mine] = stub.commands[0]!;
    assert.equal(command, 'vscode.diff');
    assert.equal((theirs as vscode.Uri).scheme, 'mc-view');
    assert.equal(mine, file.document.uri);
    assert.deepEqual(host.members.A!.bytes, page('theirs\n'));
  } finally {
    host.close();
  }
});
