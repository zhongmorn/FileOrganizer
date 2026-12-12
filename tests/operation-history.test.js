import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendOperationHistory, readOperationHistory } from '../electron/operation-history.js';
import { getUndoableEntries, getUndoneOperationIds } from '../src/shared/operation-history.js';

let tempDirectory;

describe('operation history store', () => {
  afterEach(async () => {
    if (tempDirectory) {
      await rm(tempDirectory, { recursive: true, force: true });
      tempDirectory = undefined;
    }
  });

  it('persists newest operation entries first with restore data', async () => {
    tempDirectory = await mkdtemp(path.join(tmpdir(), 'album-history-'));
    const historyFile = path.join(tempDirectory, 'history.json');

    const first = await appendOperationHistory(historyFile, {
      type: 'operation',
      label: '应用改名',
      count: 1,
      results: [{ from: 'A.jpg', to: 'B.jpg', ok: true }]
    });
    const second = await appendOperationHistory(historyFile, {
      type: 'time',
      label: '一键改时间',
      count: 2,
      results: [{ path: 'B.jpg', ok: true, previous: { modifiedAtMs: 1 } }]
    });

    const history = await readOperationHistory(historyFile);

    expect(history.entries.map((entry) => entry.id)).toEqual([second.id, first.id]);
    expect(history.entries[0]).toMatchObject({
      type: 'time',
      label: '一键改时间',
      count: 2
    });
    expect(history.entries[1].results).toEqual([{ from: 'A.jpg', to: 'B.jpg', ok: true }]);
  });

  it('keeps only the configured number of recent entries', async () => {
    tempDirectory = await mkdtemp(path.join(tmpdir(), 'album-history-'));
    const historyFile = path.join(tempDirectory, 'history.json');

    await appendOperationHistory(historyFile, { type: 'operation', label: 'first', count: 1 }, { limit: 2 });
    await appendOperationHistory(historyFile, { type: 'operation', label: 'second', count: 1 }, { limit: 2 });
    await appendOperationHistory(historyFile, { type: 'operation', label: 'third', count: 1 }, { limit: 2 });

    const history = await readOperationHistory(historyFile);

    expect(history.entries.map((entry) => entry.label)).toEqual(['third', 'second']);
  });

  it('keeps every concurrent append and leaves no temporary files', async () => {
    tempDirectory = await mkdtemp(path.join(tmpdir(), 'album-history-'));
    const historyFile = path.join(tempDirectory, 'history.json');
    const saved = await Promise.all([
      appendOperationHistory(historyFile, { label: 'first' }),
      appendOperationHistory(historyFile, { label: 'second' }),
      appendOperationHistory(historyFile, { label: 'third' })
    ]);

    expect((await readOperationHistory(historyFile)).entries).toEqual(saved.reverse());
    expect(await readdir(tempDirectory)).toEqual(['history.json']);
  });

  it.each(['{ incomplete JSON', '{"entries": false}'])('preserves an unreadable history file', async (contents) => {
    tempDirectory = await mkdtemp(path.join(tmpdir(), 'album-history-'));
    const historyFile = path.join(tempDirectory, 'history.json');
    await writeFile(historyFile, contents, 'utf8');

    await expect(appendOperationHistory(historyFile, { label: 'new' })).rejects.toThrow();
    expect(await readFile(historyFile, 'utf8')).toBe(contents);
  });
});

function moved(from, to) {
  return { from, to, ok: true };
}

function batch(id, results) {
  return { id, type: 'operation', results };
}

function undo(id, results, sourceHistoryId) {
  return { id, type: 'undo', results, metadata: { sourceHistoryId } };
}

describe('undoable operation history', () => {
  it('orders time edits alongside renames and recognizes only a complete matching restore', () => {
    const previous = { createdAtMs: 12, modifiedAtMs: 34.5, accessedAtMs: 56 };
    const renamed = batch('rename', [moved('C:/a', 'C:/b')]);
    const time = {
      id: 'time', type: 'time', count: 2,
      results: ['c:/B', 'C:/c'].map(path => ({ path, ok: true, previous, newTimeMs: 70 }))
    };
    const movedAgain = batch('move', [moved('C:/c', 'C:/d')]);
    const history = [movedAgain, time, renamed];
    expect(getUndoableEntries(history)).toEqual([movedAgain]);
    history.unshift(undo('undo-move', [moved('C:/d', 'C:/c')], movedAgain.id));
    expect(getUndoableEntries(history)).toEqual([time]);

    const restored = time.results.map(({ path }) => ({ ok: true, path, restored: previous }));
    const partial = undo('partial', restored.slice(0, 1), time.id);
    const wrong = undo('wrong', restored.map(r => ({ ...r, restored: { ...previous, accessedAtMs: 0 } })), time.id);
    expect(getUndoableEntries([partial, wrong, ...history])).toEqual([time]);
    history.unshift(undo('undo-time', restored.reverse(), time.id));
    expect(getUndoableEntries(history)).toEqual([renamed]);
    expect(getUndoneOperationIds(history)).toEqual(new Set([time.id, movedAgain.id]));
  });

  it('omits time records without complete and distinct file snapshots', () => {
    const previous = { createdAtMs: 0, accessedAtMs: 3, modifiedAtMs: 9 };
    const item = { path: 'C:/a', ok: true, newTimeMs: 50, previous };
    const time = { id: 'time', type: 'time', results: [item] };
    expect(getUndoableEntries([time])).toEqual([time]);
    expect(getUndoableEntries([{ ...time, count: 2 }])).toEqual([]);
    for (const invalid of [{ previous: {} }, { previous: { ...previous, accessedAtMs: null } },
      { path: '' }, { ok: false }, { newTimeMs: NaN }]) {
      expect(getUndoableEntries([{ ...time, results: [{ ...item, ...invalid }] }])).toEqual([]);
    }
    expect(getUndoableEntries([{ ...time, results: [item, { ...item, path: 'c:/A' }] }])).toEqual([]);
  });

  it('never offers a partial undo when a saved batch repeats a source or destination', () => {
    const badSource = batch('bad-source', [moved('a', 'b'), moved('a', 'c')]);
    const badTarget = batch('bad-target', [moved('x', 'C:/A.jpg'), moved('y', 'c:/a.jpg')]);
    expect(getUndoableEntries([badSource, badTarget])).toEqual([]);
  });

  it('counts only complete linked undos and ignores invalid non-file history', () => {
    const renamed = batch('rename', [moved('a.jpg', 'b.jpg'), moved('c.jpg', 'd.jpg')]);
    const unlinked = undo('wrong-id', [moved('b.jpg', 'a.jpg'), moved('d.jpg', 'c.jpg')], 'missing');
    const partial = undo('partial', [moved('b.jpg', 'a.jpg')], renamed.id);
    const failed = undo('failed', [moved('b.jpg', 'a.jpg'), { ...moved('d.jpg', 'c.jpg'), ok: false }], renamed.id);
    const history = [unlinked, partial, failed, { id: 'time', type: 'time' }, null, batch('invalid', [moved('e', 'e')]), renamed];

    expect(getUndoableEntries(history)).toEqual([renamed]);
    expect(getUndoneOperationIds(history)).toEqual(new Set());

    const completed = undo('complete', [moved('d.jpg', 'c.jpg'), moved('b.jpg', 'a.jpg')], renamed.id);
    expect(getUndoableEntries([completed, ...history])).toEqual([]);
    expect(getUndoneOperationIds([completed, ...history])).toEqual(new Set([renamed.id]));
  });

  it('pairs a legacy undo to the closest earlier active batch with all inverse paths', () => {
    const old = batch('old', [moved('a.jpg', 'b.jpg'), moved('comma,d.jpg', 'e.jpg')]);
    const newestMatch = batch('closest', [...old.results]);
    const legacyUndo = undo('legacy', [moved('e.jpg', 'comma,d.jpg'), moved('b.jpg', 'a.jpg')]);
    const later = batch('later', [moved('x.jpg', 'y.jpg')]);
    const history = [later, legacyUndo, newestMatch, old];

    expect(getUndoableEntries(history)).toEqual([later, old]);
    expect(getUndoneOperationIds(history)).toEqual(new Set([newestMatch.id]));
  });

  it('blocks an older overlapping batch until the later operation has been undone', () => {
    const older = batch('older', [moved('C:\\Pictures\\A.jpg', 'C:\\Pictures\\B.jpg')]);
    const newer = batch('newer', [moved('c:/pictures/b.jpg', 'c:/pictures/a.jpg')]);
    const unrelated = batch('unrelated', [moved('other.jpg', 'new.jpg')]);
    const history = [newer, unrelated, older];

    expect(getUndoableEntries(history)).toEqual([newer, unrelated]);
    expect(getUndoneOperationIds(history)).toEqual(new Set());

    const completed = undo('undo-newer', [moved('c:/pictures/a.jpg', 'c:/pictures/b.jpg')], newer.id);
    expect(getUndoableEntries([completed, ...history])).toEqual([unrelated, older]);
    expect(getUndoneOperationIds([completed, ...history])).toEqual(new Set([newer.id]));
  });
});
