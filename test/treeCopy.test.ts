import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Entry, PaneProvider } from '../src/core/provider';
import { TransferQueue, type TransferRequest } from '../src/core/transferQueue';
import { planCopy, removeMovedFolders, type ConflictAnswer, type CopyRequest } from '../src/core/treeCopy';
import { LocalProvider } from '../src/providers/localProvider';
import { UssProvider } from '../src/providers/ussProvider';
import type { SessionManager } from '../src/zowe/sessions';
import type { PaneLocation, TransferOptions } from '../src/shared/protocol';
import { fakeZosmf } from './support/zosmf';

const options = (over: Partial<TransferOptions> = {}): TransferOptions => ({
  mode: 'binary', codepage: 'IBM-037', longLines: 'abort', onConflict: 'ask', destination: '*',
  ...over,
});

// A page size of 2, so every folder below is bigger than one pane-full: a copy
// has to see past what the pane would show.
const local = new LocalProvider(() => 2);

function at(dir: string): PaneLocation {
  return { kind: 'local', profile: '', path: dir };
}

/** Writes `files` (relative path → content) under a new temporary directory. */
async function tree(files: Record<string, string> = {}, dirs: string[] = []): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-tree-'));
  for (const dir of dirs) await fs.mkdir(path.join(root, dir), { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }
  return root;
}

/** Everything under `root`, as sorted `relative/path` → content, `dir/` for folders. */
async function contents(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const dirent of await fs.readdir(root, { withFileTypes: true, recursive: true })) {
    const full = path.join(dirent.parentPath, dirent.name);
    const relative = path.relative(root, full).split(path.sep).join('/');
    out[dirent.isDirectory() ? `${relative}/` : relative] = dirent.isDirectory() ? '' : await fs.readFile(full, 'utf8');
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

async function entries(dir: string, ...names: string[]): Promise<Entry[]> {
  const listing = await local.list(at(dir), new AbortController().signal, { all: true });
  return names.map((name) => {
    const entry = listing.entries.find((e) => path.basename(e.dto.id) === name);
    assert.ok(entry, `${name} is in ${dir}`);
    return entry;
  });
}

function request(over: Partial<CopyRequest> & Pick<CopyRequest, 'sourceLoc' | 'targetLoc' | 'entries'>): CopyRequest {
  return {
    source: local, target: local, options: options(), move: false, binaryExtensions: [],
    ask: async () => assert.fail('nothing should have been asked'),
    signal: new AbortController().signal,
    ...over,
  };
}

/** Runs the planned transfers to the end; resolves with how many failed. */
function runAll(requests: TransferRequest[]): Promise<string[]> {
  if (requests.length === 0) return Promise.resolve([]);
  return new Promise((resolve) => {
    let finished = 0;
    let errors: string[] = [];
    const queue = new TransferQueue(
      () => 4,
      (jobs) => { errors = jobs.filter((j) => j.state === 'failed').map((j) => `${j.label}: ${j.error}`); },
      () => { if (++finished === requests.length) setImmediate(() => resolve(errors)); },
    );
    queue.enqueue(requests);
  });
}

test('a folder is copied with everything in it, empty folders included', async () => {
  const from = await tree({
    'src/a.txt': 'A', 'src/b.txt': 'B', 'src/c.txt': 'C',
    'src/deep/d.txt': 'D', 'src/deep/deeper/e.txt': 'E',
  }, ['src/empty']);
  const to = await tree();

  const plan = await planCopy(request({ sourceLoc: at(from), targetLoc: at(to), entries: await entries(from, 'src') }));
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.foldersMade, 1);
  assert.deepEqual(await runAll(plan.requests), []);

  assert.deepEqual(await contents(to), {
    'src/': '', 'src/a.txt': 'A', 'src/b.txt': 'B', 'src/c.txt': 'C',
    'src/deep/': '', 'src/deep/d.txt': 'D', 'src/deep/deeper/': '', 'src/deep/deeper/e.txt': 'E',
    'src/empty/': '',
  });
});

test('copying into a folder that is there merges, and asks only about what exists', async () => {
  const from = await tree({ 'src/a.txt': 'new A', 'src/b.txt': 'new B', 'src/c.txt': 'new C' });
  const to = await tree({ 'src/a.txt': 'old A', 'src/b.txt': 'old B', 'src/keep.txt': 'mine' });
  const asked: string[] = [];

  const plan = await planCopy(request({
    sourceLoc: at(from), targetLoc: at(to), entries: await entries(from, 'src'),
    ask: async (name, _where, many): Promise<ConflictAnswer> => {
      asked.push(name);
      assert.ok(many, 'a folder is more than one thing, so "all" is offered');
      return { answer: 'skip', all: true };
    },
  }));
  assert.deepEqual(await runAll(plan.requests), []);

  assert.equal(asked.length, 1, 'Skip All answers for the rest');
  assert.equal(plan.foldersMade, 0, 'the folder was already there');
  assert.deepEqual(await contents(to), {
    'src/': '', 'src/a.txt': 'old A', 'src/b.txt': 'old B', 'src/c.txt': 'new C', 'src/keep.txt': 'mine',
  });
});

test('a folder is never copied into itself', async () => {
  const root = await tree({ 'src/a.txt': 'A' }, ['src/inner']);
  const plan = await planCopy(request({
    sourceLoc: at(root), targetLoc: at(path.join(root, 'src', 'inner')), entries: await entries(root, 'src'),
  }));
  assert.equal(plan.requests.length, 0);
  assert.match(plan.problems.join(), /cannot be copied into itself/);
  assert.deepEqual(await fs.readdir(path.join(root, 'src', 'inner')), [], 'nothing was made on the way');
});

test('a file is never copied onto itself, whatever the overwrite answer', async () => {
  // Both panes in one folder: the source would be read while it is rewritten.
  const root = await tree({ 'a.txt': 'A' });
  const plan = await planCopy(request({
    sourceLoc: at(root), targetLoc: at(root), entries: await entries(root, 'a.txt'),
    options: options({ onConflict: 'overwrite' }),
  }));
  assert.equal(plan.requests.length, 0);
  assert.match(plan.problems.join(), /onto itself/);
});

test('two files that would be stored under one name are caught before either is written', async () => {
  // A stand-in for a PDS: folders become members' homes, names become members.
  const from = await tree({ 'jcl/a.jcl': '1', 'jcl/a.txt': '2', 'jcl/b.jcl': '3' });
  const made: string[] = [];
  const pds = {
    kind: 'ds',
    label: () => 'LPAR1',
    parent: () => undefined,
    folder: async (loc: PaneLocation, name: string) => {
      made.push(name);
      return { location: { ...loc, path: `USER.${name.toUpperCase()}` }, created: true };
    },
    nameKey: (_loc: PaneLocation, name: string) => name.replace(/\..*$/, '').toUpperCase(),
    exists: async () => assert.fail('a folder this copy made has nothing to ask about'),
  } as unknown as PaneProvider;

  const plan = await planCopy(request({
    target: pds, sourceLoc: at(from), targetLoc: { kind: 'ds', profile: 'LPAR1', path: 'USER.*' },
    entries: await entries(from, 'jcl'),
  }));

  assert.deepEqual(made, ['jcl']);
  assert.deepEqual(plan.requests.map((r) => `${r.targetLoc.path}(${r.name})`).sort(),
    ['USER.JCL(a.jcl)', 'USER.JCL(b.jcl)']);
  assert.equal(plan.problems.length, 1);
  assert.match(plan.problems[0]!, /^a: it would land on the same name as 'a'/);
});

test('what cannot be copied is left out with a reason, and the rest still goes', async () => {
  const from = await tree({ 'one.txt': '1', 'dir/two.txt': '2' });
  const flat = {
    kind: 'jes',
    label: () => 'JES',
    exists: async () => false,
  } as unknown as PaneProvider;

  const plan = await planCopy(request({
    target: flat, sourceLoc: at(from), targetLoc: { kind: 'jes', profile: '', path: '' },
    entries: await entries(from, 'one.txt', 'dir'),
  }));
  assert.deepEqual(plan.requests.map((r) => r.name), ['one.txt']);
  assert.deepEqual(plan.problems, ['dir: JES cannot hold folders.']);
});

/** Runs a move to the end, as F6 does: the transfers, then the folders they emptied. */
async function move(req: CopyRequest): Promise<{ problems: string[]; kept: string[] }> {
  const plan = await planCopy(req);
  const queue = new TransferQueue(() => 4, () => {}, () => {});
  await queue.enqueue(plan.requests);
  const kept = await removeMovedFolders(req.source, plan.moved, new AbortController().signal);
  return { problems: plan.problems, kept };
}

test('a folder is moved with everything in it, and nothing is left behind', async () => {
  const from = await tree({ 'dir/a.txt': 'A', 'dir/deep/b.txt': 'B', 'stay.txt': 'S' }, ['dir/empty']);
  const to = await tree();

  const outcome = await move(request({
    sourceLoc: at(from), targetLoc: at(to), entries: await entries(from, 'dir'), move: true,
  }));

  assert.deepEqual(outcome, { problems: [], kept: [] });
  assert.deepEqual(await contents(to), {
    'dir/': '', 'dir/a.txt': 'A', 'dir/deep/': '', 'dir/deep/b.txt': 'B', 'dir/empty/': '',
  });
  assert.deepEqual(await contents(from), { 'stay.txt': 'S' });
});

test('a folder with something skipped in it is kept, and so are the folders around it', async () => {
  const from = await tree({ 'dir/a.txt': 'new A', 'dir/sub/b.txt': 'new B', 'dir/sub/c.txt': 'new C', 'dir/other/d.txt': 'D' });
  const to = await tree({ 'dir/sub/b.txt': 'old B' });

  const outcome = await move(request({
    sourceLoc: at(from), targetLoc: at(to), entries: await entries(from, 'dir'), move: true,
    ask: async (): Promise<ConflictAnswer> => ({ answer: 'skip', all: false }),
  }));

  assert.deepEqual(outcome.problems, []);
  assert.deepEqual(outcome.kept, ['sub: kept, with 1 thing in it that was not moved.'],
    'only the folder that holds the skipped file is named, not dir around it');
  assert.deepEqual(await contents(from), { 'dir/': '', 'dir/sub/': '', 'dir/sub/b.txt': 'new B' });
  assert.deepEqual(await contents(to), {
    'dir/': '', 'dir/a.txt': 'new A', 'dir/other/': '', 'dir/other/d.txt': 'D',
    'dir/sub/': '', 'dir/sub/b.txt': 'old B', 'dir/sub/c.txt': 'new C',
  });
});

test('a folder is never moved into itself, and stays where it was', async () => {
  const root = await tree({ 'src/a.txt': 'A' }, ['src/inner']);
  const outcome = await move(request({
    sourceLoc: at(root), targetLoc: at(path.join(root, 'src', 'inner')), entries: await entries(root, 'src'), move: true,
  }));
  assert.match(outcome.problems.join(), /cannot be copied into itself/);
  assert.deepEqual(outcome.kept, []);
  assert.deepEqual(await contents(root), { 'src/': '', 'src/a.txt': 'A', 'src/inner/': '' });
});

test('the queue says when every transfer it was given is over, a cancelled one included', async () => {
  const from = await tree({ 'a.txt': 'A', 'b.txt': 'B' });
  const to = await tree();
  const plan = await planCopy(request({ sourceLoc: at(from), targetLoc: at(to), entries: await entries(from, 'a.txt', 'b.txt') }));
  // One at a time, so the second is still queued when it is cancelled.
  let ids: string[] = [];
  const queue = new TransferQueue(() => 1, (jobs) => { ids = jobs.map((j) => j.id); }, () => {});
  const finished = queue.enqueue(plan.requests);
  queue.cancel(ids[1]!);
  await finished;
  assert.deepEqual(Object.keys(await contents(to)), ['a.txt']);
});

test('an empty move is over at once', async () => {
  const queue = new TransferQueue(() => 1, () => {}, () => {});
  await queue.enqueue([]);
});

test('F6 refuses a relative spelling of the source even with overwrite enabled', async () => {
  const root = await tree({ 'demo.txt': 'only copy' }, ['sub']);
  for (const [dir, destination] of [[root, './*'], [path.join(root, 'sub'), '../*']] as const) {
    const plan = await planCopy(request({
      sourceLoc: at(root), targetLoc: at(dir), entries: await entries(root, 'demo.txt'), move: true,
      options: options({ destination, onConflict: 'overwrite' }),
    }));
    assert.equal(plan.requests.length, 0);
    assert.match(plan.problems.join(), /onto itself/);
  }
});

test('F6 leaves a file arriving between the empty check and directory removal', async () => {
  const from = await tree({}, ['src']);
  const plan = await planCopy(request({
    sourceLoc: at(from), targetLoc: at(await tree()), entries: await entries(from, 'src'), move: true,
  }));
  const racing = new LocalProvider(() => 2);
  racing.list = async (...args) => {
    const listing = await local.list(...args);
    await fs.writeFile(path.join(from, 'src', 'late'), 'keep');
    return listing;
  };
  const kept = await removeMovedFolders(racing, plan.moved, new AbortController().signal);
  assert.deepEqual(await contents(from), { 'src/': '', 'src/late': 'keep' });
  assert.match(kept.join(), /src: kept/);
});

test('Shift+F6 suggests the full local filename and requires consent before replacing a file', async () => {
  const dir = await tree({ 'demo.txt': 'A', demo: 'B' });
  const [file] = await entries(dir, 'demo.txt');
  assert.equal(file!.dto.renameName, 'demo.txt');
  const asked: string[] = [];
  await local.rename(at(dir), file!, 'demo', async (name) => { asked.push(name); return false; });
  assert.deepEqual(asked, ['demo']);
  assert.deepEqual(await contents(dir), { 'demo.txt': 'A', demo: 'B' });
  await local.rename(at(dir), file!, 'demo', async () => true);
  assert.deepEqual(await contents(dir), { demo: 'A' });
});

test('Auto uses each original filename even when the destination extension changes', async () => {
  const from = await tree({ 'data.ZIP': 'binary', 'readme.txt': 'text' });
  const to = await tree();
  const plan = await planCopy(request({
    sourceLoc: at(from), targetLoc: at(to), entries: await entries(from, 'data.ZIP', 'readme.txt'),
    options: options({ mode: 'auto', destination: '*.out' }), binaryExtensions: ['.zip'],
  }));
  assert.deepEqual(plan.requests.map((r) => [r.name, r.options.mode]), [['data.ZIP.out', 'binary'], ['readme.txt.out', 'text']]);
});

test('USS normalizes relative names and uses non-recursive removal only for move cleanup', async () => {
  const flags: boolean[] = [];
  const sessions = {
    host: async () => ({ session: {}, api: { Delete: {
      ussFile: async (_session: unknown, _path: string, recursive: boolean) => flags.push(recursive),
    } } }),
    fileService: (_session: unknown, run: () => unknown) => run(),
  } as unknown as SessionManager;
  const uss = new UssProvider(sessions, { pageSize: () => 10, binaryExtensions: () => [] });
  const loc: PaneLocation = { kind: 'uss', profile: 'LPAR1', path: '/u' };
  const entry: Entry = {
    dto: { id: '/u/src', name: 'src', kind: 'dir', cells: {} }, ref: { path: '/u/src', isDirectory: true },
  };
  assert.ok(uss.sameFile(entry, loc, 'other/../src'));
  await uss.removeEmptyFolder(loc, entry);
  await uss.remove(loc, [entry]);
  assert.deepEqual(flags, [false, true]);
});

test('move cleanup never falls back to deleting a whole library', async () => {
  let deleted = false;
  const source = {
    list: async () => ({ entries: [] }),
    remove: async () => { deleted = true; },
  } as unknown as PaneProvider;
  const parentLoc: PaneLocation = { kind: 'ds', profile: 'LPAR1', path: 'USER.*' };
  const inside = { ...parentLoc, path: 'USER.LIB' };
  const entry: Entry = { dto: { id: inside.path, name: inside.path, kind: 'dir', cells: {} }, ref: {} };
  const kept = await removeMovedFolders(source, [{ entry, parentLoc, inside }], new AbortController().signal);
  assert.equal(deleted, false);
  assert.match(kept.join(), /USER.LIB: kept/);
});

test('a copy to USS lists the target once, however many files there are, and the root like any directory', async () => {
  const names = Array.from({ length: 20 }, (_, i) => `f${i}`);
  const root = await tree(Object.fromEntries(names.map((name) => [name, 'x'])));
  for (const at of ['/u/me', '']) {
    const host = await fakeZosmf({ uss: { f3: { bytes: Buffer.from('old') } } });
    try {
      const asked: string[] = [];
      const plan = await planCopy(request({
        sourceLoc: { kind: 'local', profile: '', path: root }, targetLoc: { kind: 'uss', profile: 'p', path: at },
        target: host.uss, entries: await entries(root, ...names),
        ask: async (name) => { asked.push(name); return { answer: 'skip', all: false }; },
      }));
      assert.deepEqual(plan.problems, []);
      assert.deepEqual(asked, ['f3']);
      assert.equal(plan.requests.length, 19);
      assert.equal(host.requests.length, 1);
    } finally {
      host.close();
    }
  }
});
