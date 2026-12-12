import { mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileActions } from '../electron/file-actions.js';
import { getUndoableEntries } from '../src/shared/operation-history.js';

describe('file action history', () => {
  let root;
  let historyFile;
  let original;
  let renamed;
  let actions;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'file-organizer-actions-'));
    historyFile = join(root, 'history.json');
    original = join(root, '原名.jpg');
    renamed = join(root, '新文件名.png');
    await writeFile(original, 'photo');
    actions = createFileActions(historyFile);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('restores a move then an Excel rename across sessions, once each and in order', async () => {
    const first = await actions.execute([{ from: original, to: renamed, changed: true }], { mode: 'spreadsheet' });
    const moved = join(root, '归档', '已整理.png');
    const second = await actions.execute([{ from: renamed, to: moved, changed: true }], { mode: 'rename-move' });
    const reopened = createFileActions(historyFile);
    await expect(reopened.undo(first.historyId)).rejects.toThrow('后续改动');
    expect(await readFile(moved, 'utf8')).toBe('photo');
    await reopened.undo(second.historyId);
    expect(await readFile(renamed, 'utf8')).toBe('photo');
    await expect(reopened.undo(second.historyId)).rejects.toThrow('已撤销');
    await reopened.undo(first.historyId);
    expect(await readFile(original, 'utf8')).toBe('photo');
    expect(getUndoableEntries((await actions.getHistory()).entries)).toEqual([]);
  });

  it('guards concurrent requests and allows retry after an original path conflict', async () => {
    const { historyId } = await actions.execute([{ from: original, to: renamed, changed: true }]);
    await writeFile(original, 'unrelated');
    await expect(actions.undo(historyId)).rejects.toThrow('已有文件');
    expect(actions.isBusy).toBe(false);
    expect((await actions.getHistory()).entries).toHaveLength(1);
    expect(await readFile(original, 'utf8')).toBe('unrelated');
    await rename(original, join(root, 'other.jpg'));
    const pending = actions.undo(historyId);
    expect(actions.isBusy).toBe(true);
    await expect(actions.undo(historyId)).rejects.toThrow('正在处理文件');
    await pending;
    expect(actions.isBusy).toBe(false);
    expect(await readFile(original, 'utf8')).toBe('photo');
  });

  it('keeps this session undoable if a damaged history file cannot be updated', async () => {
    await writeFile(historyFile, 'broken history');
    const result = await actions.execute([{ from: original, to: renamed, changed: true }]);
    expect(result.sessionOnly).toBe(true);
    await actions.undo(result.historyId);
    expect(await readFile(original, 'utf8')).toBe('photo');
    expect(await readFile(historyFile, 'utf8')).toBe('broken history');
    expect(getUndoableEntries((await actions.getHistory()).entries)).toEqual([]);
  });

  it('follows the new file ID after a move to another volume has been undone', async () => {
    const first = await actions.execute([{ from: original, to: renamed, changed: true }]);
    const archived = join(root, 'other-volume.png');
    const second = await actions.execute([{ from: renamed, to: archived, changed: true }]);
    const { entries } = await actions.getHistory();
    // Emulate a prior cross-volume copy without requiring a second mounted drive.
    entries[0].results[0].sourceFileId = 'old-device:old-id';
    entries[1].results[0].fileId = 'old-device:old-id';
    await writeFile(historyFile, JSON.stringify({ entries }));
    const stats = await stat(archived, { bigint: true });
    if (!stats.ino) return;
    await actions.undo(second.historyId);
    await actions.undo(first.historyId);
    expect(await readFile(original, 'utf8')).toBe('photo');
  });
});
