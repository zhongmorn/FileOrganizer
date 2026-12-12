import { lstat, mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyFileTimes, undoFileTimes } from '../electron/file-time.js';

let tempDirectory;
const windows = process.platform === 'win32';
const appliedTime = Date.UTC(2026, 5, 30, 8);

async function writeFixture(fileName) {
  tempDirectory ??= await mkdtemp(path.join(tmpdir(), 'album-file-time-'));
  const filePath = path.join(tempDirectory, fileName);
  await writeFile(filePath, 'example');
  await utimes(filePath, Date.UTC(2024, 0, 1) / 1000 + 0.123456, Date.UTC(2025, 0, 1) / 1000 + 0.654321);
  return filePath;
}

async function readTimes(filePath) {
  const stats = await lstat(filePath, { bigint: true });
  return { createdAtNs: stats.birthtimeNs, accessedAtNs: stats.atimeNs, modifiedAtNs: stats.mtimeNs };
}

function expectRestoredTimes(actual, original, tolerance) {
  if (windows) {
    expect(actual.createdAtNs >= original.createdAtNs - tolerance && actual.createdAtNs <= original.createdAtNs + tolerance).toBe(true);
  }
  for (const key of ['accessedAtNs', 'modifiedAtNs']) {
    expect(actual[key] >= original[key] - tolerance && actual[key] <= original[key] + tolerance).toBe(true);
  }
}

describe('file time operations', () => {
  afterEach(async () => {
    if (tempDirectory) {
      await rm(tempDirectory, { recursive: true, force: true });
      tempDirectory = undefined;
    }
  });

  it('updates file modified times and records previous times', async () => {
    tempDirectory = await mkdtemp(path.join(tmpdir(), 'album-file-time-'));
    const firstPath = path.join(tempDirectory, 'first.txt');
    const secondPath = path.join(tempDirectory, 'second.txt');
    await writeFile(firstPath, 'first');
    await writeFile(secondPath, 'second');

    const startMs = Date.UTC(2026, 5, 30, 8, 0, 0);
    const result = await applyFileTimes([
      { path: firstPath, newTimeMs: startMs },
      { path: secondPath, newTimeMs: startMs + 2000 }
    ]);

    const firstStat = await stat(firstPath);
    const secondStat = await stat(secondPath);

    expect(result.count).toBe(2);
    expect(result.results[0]).toMatchObject({
      path: firstPath,
      ok: true,
      newTimeMs: startMs
    });
    expect(result.results[0].previous.modifiedAtMs).toEqual(expect.any(Number));
    expect(Math.round(firstStat.mtimeMs / 1000)).toBe(Math.round(startMs / 1000));
    expect(Math.round(secondStat.mtimeMs / 1000)).toBe(Math.round((startMs + 2000) / 1000));
  }, 30000);

  it('sets and restores independent timestamps on paths with Unicode, spaces and apostrophes', async () => {
    const firstPath = await writeFixture("照片 file's [1].jpg");
    const secondPath = await writeFixture("Another file's [2].jpg");
    const firstBefore = await readTimes(firstPath);
    const secondBefore = await readTimes(secondPath);
    expect(new Set(Object.values(firstBefore)).size).toBe(3);

    const { results } = await applyFileTimes([
      { path: firstPath, newTimeMs: appliedTime },
      { path: secondPath, newTimeMs: appliedTime + 1000 }
    ]);
    expect(results[0].fileId).toMatch(/^\d+:\d+$/);
    const target = BigInt(appliedTime) * 1000000n;
    expectRestoredTimes(await readTimes(firstPath), { createdAtNs: target, accessedAtNs: target, modifiedAtNs: target }, windows ? 0n : 2000n);

    const progress = [];
    const undone = await undoFileTimes(results, { onProgress: update => progress.push(update) });
    expect(undone).toMatchObject({ ok: true, count: 2, results: [{ path: firstPath, restored: results[0].previous }, { path: secondPath }] });
    expect(progress.map(({ phase, current }) => [phase, current])).toEqual([['undo', 1], ['undo', 2]]);
    expectRestoredTimes(await readTimes(firstPath), firstBefore, windows ? 0n : 2000n);
    expectRestoredTimes(await readTimes(secondPath), secondBefore, windows ? 0n : 2000n);
  }, 30000);

  it('restores fractional timestamps from a legacy record and refuses a later modification', async () => {
    const filePath = await writeFixture('older-history.txt');
    const before = await readTimes(filePath);
    const { results: [{ previous }] } = await applyFileTimes([{ path: filePath, newTimeMs: appliedTime }]);
    const legacy = { ok: true, path: filePath, previous, newTimeMs: appliedTime };

    await utimes(filePath, appliedTime / 1000, appliedTime / 1000 + 2);
    const modified = await readTimes(filePath);
    await expect(undoFileTimes([legacy])).rejects.toThrow('修改时间已有变动');
    expect(await readTimes(filePath)).toEqual(modified);

    await utimes(filePath, appliedTime / 1000, appliedTime / 1000);
    await undoFileTimes([legacy]);
    expectRestoredTimes(await readTimes(filePath), before, 2000n);
  }, 30000);

  it('refuses the entire undo if a later path points to a replacement file', async () => {
    const firstPath = await writeFixture('first.txt');
    const secondPath = await writeFixture('second.txt');
    const { results } = await applyFileTimes([
      { path: firstPath, newTimeMs: appliedTime },
      { path: secondPath, newTimeMs: appliedTime }
    ]);
    const firstAfter = await readTimes(firstPath);
    await rename(secondPath, path.join(tempDirectory, 'original.txt'));
    await writeFile(secondPath, 'replacement');
    await utimes(secondPath, appliedTime / 1000, appliedTime / 1000);
    const replacementBefore = await readTimes(secondPath);

    await expect(undoFileTimes(results)).rejects.toThrow('文件已被替换');
    expect(await readTimes(firstPath)).toEqual(firstAfter);
    expect(await readTimes(secondPath)).toEqual(replacementBefore);
  }, 30000);

  it('preflights missing files, duplicate files and invalid times before writing', async () => {
    const firstPath = await writeFixture('first.txt');
    const firstBefore = await readTimes(firstPath);
    const valid = { path: firstPath, newTimeMs: appliedTime };
    await expect(applyFileTimes([valid, { path: path.join(tempDirectory, 'missing.txt'), newTimeMs: appliedTime }])).rejects.toThrow('找不到文件');
    await expect(applyFileTimes([valid, valid])).rejects.toThrow('同一文件');
    await expect(applyFileTimes([valid, { ...valid, newTimeMs: Infinity }])).rejects.toThrow('文件时间无效');
    expect(await readTimes(firstPath)).toEqual(firstBefore);
  });
});
