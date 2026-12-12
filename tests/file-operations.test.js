import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { executeOperations, undoOperations, validateOperationConflicts } from '../src/shared/file-operations.js';

describe('file operation execution helpers', () => {
  it('reports target conflicts before applying operations', async () => {
    await withTempDir(async (dir) => {
      const from = join(dir, 'source.txt');
      const to = join(dir, 'target.txt');
      await writeFile(from, 'source');
      await writeFile(to, 'target');

      const result = await validateOperationConflicts([{ changed: true, from, to, oldName: 'source.txt', newName: 'target.txt' }]);

      expect(result).toMatchObject({
        ok: false,
        conflictCount: 1,
        conflicts: [{ from, to, oldName: 'source.txt', newName: 'target.txt' }]
      });
    });
  });

  it('emits progress while executing operations', async () => {
    await withTempDir(async (dir) => {
      const firstFrom = join(dir, 'a.txt');
      const secondFrom = join(dir, 'b.txt');
      const firstTo = join(dir, 'renamed-a.txt');
      const secondTo = join(dir, 'renamed-b.txt');
      await writeFile(firstFrom, 'a');
      await writeFile(secondFrom, 'b');
      const progress = [];

      const result = await executeOperations(
        [
          { changed: true, from: firstFrom, to: firstTo },
          { changed: true, from: secondFrom, to: secondTo }
        ],
        { onProgress: (event) => progress.push(event) }
      );

      expect(result.count).toBe(2);
      expect(progress.map((event) => [event.current, event.total, event.phase])).toEqual([
        [1, 2, 'execute'],
        [2, 2, 'execute']
      ]);
      expect(await readFile(firstTo, 'utf8')).toBe('a');
      expect(await readFile(secondTo, 'utf8')).toBe('b');
    });
  });

  it('undoes completed operations in reverse order', async () => {
    await withTempDir(async (dir) => {
      const original = join(dir, 'original.txt');
      const renamed = join(dir, 'renamed.txt');
      await writeFile(renamed, 'content');
      const progress = [];

      const result = await undoOperations(
        [{ from: original, to: renamed, ok: true }],
        { onProgress: (event) => progress.push(event) }
      );

      expect(result).toMatchObject({ ok: true, count: 1 });
      expect(progress).toEqual([{ phase: 'undo', current: 1, total: 1, from: renamed, to: original }]);
      expect(await readFile(original, 'utf8')).toBe('content');
    });
  });

  it.each(['swap', 'chain'])('restores original contents through a %s', async (kind) => {
    await withTempDir(async (dir) => {
      const a = join(dir, 'a.txt');
      const b = join(dir, 'b.txt');
      const target = kind === 'swap' ? a : join(dir, 'c.txt');
      await writeFile(a, 'A');
      await writeFile(b, 'B');
      const executed = await executeOperations([
        { changed: true, from: a, to: b },
        { changed: true, from: b, to: target }
      ]);
      expect(await readFile(b, 'utf8')).toBe('A');
      expect(await readFile(target, 'utf8')).toBe('B');

      const progress = [];
      const undone = await undoOperations(executed.results, { onProgress: ({ from }) => progress.push(from) });
      expect(undone).toMatchObject({ ok: true, count: 2 });
      expect(progress).toEqual([target, b]);
      expect(await readFile(a, 'utf8')).toBe('A');
      expect(await readFile(b, 'utf8')).toBe('B');
      expect((await readdir(dir)).sort()).toEqual(['a.txt', 'b.txt']);
    });
  });

  it.each(['missing', 'occupied', 'replaced'])('preflights the entire undo when a path is %s', async (kind) => {
    await withTempDir(async (dir) => {
      const a = join(dir, 'a.txt');
      const b = join(dir, 'b.txt');
      const renamedA = join(dir, 'renamed-a.txt');
      const renamedB = join(dir, 'renamed-b.txt');
      await writeFile(a, 'A');
      await writeFile(b, 'B');
      const executed = await executeOperations([
        { changed: true, from: a, to: renamedA },
        { changed: true, from: b, to: renamedB }
      ]);
      if (kind === 'missing') {
        await rm(renamedA);
      } else if (kind === 'occupied') {
        await writeFile(a, 'unrelated');
      } else {
        await rename(renamedA, join(dir, 'original-a.txt'));
        await writeFile(renamedA, 'unrelated');
      }

      const matchingError = { missing: /找不到/, occupied: /原路径已有文件/, replaced: /文件已被替换/ }[kind];
      await expect(undoOperations(executed.results)).rejects.toThrow(matchingError);
      await expect(readFile(b, 'utf8')).rejects.toHaveProperty('code', 'ENOENT');
      expect(await readFile(renamedB, 'utf8')).toBe('B');
      if (kind !== 'missing') {
        expect(await readFile(kind === 'occupied' ? a : renamedA, 'utf8')).toBe('unrelated');
      }
    });
  });

  it('keeps in-place edits when undoing consecutive batches', async () => {
    await withTempDir(async (dir) => {
      const a = join(dir, 'a.txt');
      const b = join(dir, 'b.txt');
      const c = join(dir, 'c.txt');
      await writeFile(a, 'initial');
      const first = await executeOperations([{ changed: true, from: a, to: b }]);
      const second = await executeOperations([{ changed: true, from: b, to: c }]);
      expect(first.results[0].fileId).toMatch(/^\d+:\d+$/);
      expect(second.results[0].fileId).toBe(first.results[0].fileId);
      await writeFile(c, 'edited');

      await undoOperations(second.results);
      await undoOperations(first.results);
      expect(await readFile(a, 'utf8')).toBe('edited');
    });
  });

  it('rolls back a completed undo step without overwriting a late target', async () => {
    await withTempDir(async (dir) => {
      const a = join(dir, 'a.txt');
      const b = join(dir, 'b.txt');
      const c = join(dir, 'c.txt');
      await writeFile(a, 'A');
      await writeFile(b, 'B');
      const executed = await executeOperations([
        { changed: true, from: a, to: b },
        { changed: true, from: b, to: c }
      ]);

      await expect(undoOperations(executed.results, {
        onProgress: () => writeFileSync(a, 'unrelated', { flag: 'wx' })
      })).rejects.toHaveProperty('code', 'EEXIST');

      expect(await readFile(a, 'utf8')).toBe('unrelated');
      expect(await readFile(b, 'utf8')).toBe('A');
      expect(await readFile(c, 'utf8')).toBe('B');
      expect((await readdir(dir)).sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
      await rm(a);
      await expect(undoOperations(executed.results)).resolves.toMatchObject({ ok: true, count: 2 });
    });
  });

  it('preserves a staged file for recovery when its original path is taken during rollback', async () => {
    await withTempDir(async (dir) => {
      const a = join(dir, 'a.txt');
      const b = join(dir, 'b.txt');
      const renamedA = join(dir, 'renamed-a.txt');
      const renamedB = join(dir, 'renamed-b.txt');
      await writeFile(a, 'A');
      await writeFile(b, 'B');
      const executed = await executeOperations([
        { changed: true, from: a, to: renamedA },
        { changed: true, from: b, to: renamedB }
      ]);

      const failure = undoOperations(executed.results, {
        onProgress: () => {
          writeFileSync(renamedB, 'unrelated source', { flag: 'wx' });
          writeFileSync(a, 'unrelated target', { flag: 'wx' });
        }
      });
      await expect(failure).rejects.toThrow(/未能自动恢复/);
      const leftovers = (await readdir(dir)).filter((entry) => entry.startsWith('.file-organizer-'));
      expect(leftovers).toHaveLength(1);
      const recoveryDir = join(dir, leftovers[0]);
      const staged = await readdir(recoveryDir);
      expect(staged).toHaveLength(1);
      expect(await readFile(join(recoveryDir, staged[0]), 'utf8')).toBe('B');
      expect(await readFile(renamedA, 'utf8')).toBe('A');
      expect(await readFile(renamedB, 'utf8')).toBe('unrelated source');
      expect(await readFile(a, 'utf8')).toBe('unrelated target');
    });
  });
});

async function withTempDir(callback) {
  const dir = await mkdtemp(join(tmpdir(), 'file-organizer-'));
  try {
    await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
