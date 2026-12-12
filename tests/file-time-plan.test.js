import { describe, expect, it } from 'vitest';
import { buildFileTimePlan, updateMediaTimes } from '../src/shared/file-time-plan.js';

const items = [
  {
    path: 'C:\\Photos\\b.jpg',
    name: 'b.jpg',
    takenAtMs: Date.UTC(2026, 0, 2)
  },
  {
    path: 'C:\\Photos\\a.jpg',
    name: 'a.jpg',
    takenAtMs: Date.UTC(2026, 0, 1)
  },
  {
    path: 'C:\\Photos\\c.mp4',
    name: 'c.mp4',
    takenAtMs: Date.UTC(2026, 0, 3)
  }
];

describe('file time plan', () => {
  it('updates the visible timeline without opening files and restores embedded photo times on undo', () => {
    const photo = { ...items[0], takenAtSource: '照片拍摄时间' };
    const apply = [{ path: photo.path, newTimeMs: 10 }];
    const changed = updateMediaTimes([photo, items[1]], apply);
    expect(changed[0]).toMatchObject({ takenAtMs: 10, modifiedAtMs: 10, accessedAtMs: 10, createdAtMs: 10 });
    expect(changed[1]).toBe(items[1]);
    const restored = { modifiedAtMs: 150, createdAtMs: 0, accessedAtMs: 50 };
    const changedTwice = updateMediaTimes(changed, [{ path: photo.path, newTimeMs: 20 }]);
    const restoredManual = updateMediaTimes(changedTwice, [
      { path: photo.path, restored: { modifiedAtMs: 10, createdAtMs: 10, accessedAtMs: 10 } }
    ], [{ type: 'time', results: apply }]);
    expect(restoredManual[0]).toMatchObject({ takenAtMs: 10, takenAtSource: '手动设置时间' });
    const undone = updateMediaTimes(changed, [{ path: photo.path, restored }]);
    expect(undone[0]).toMatchObject({ ...photo, ...restored });
    const fromDisk = { path: 'C:/A.txt', takenAtSource: '文件修改时间', takenAtMs: 10 };
    expect(updateMediaTimes([fromDisk], [{ path: 'c:/a.txt', restored }])[0])
      .toMatchObject({ ...restored, takenAtMs: 150, takenAtSource: '文件修改时间' });
  });

  it('assigns increasing file times in timeline order', () => {
    const startMs = Date.UTC(2026, 5, 30, 8, 0, 0);
    const plan = buildFileTimePlan(items, {
      startMs,
      intervalSeconds: 5
    });

    expect(plan.map((operation) => operation.path)).toEqual([
      'C:\\Photos\\c.mp4',
      'C:\\Photos\\b.jpg',
      'C:\\Photos\\a.jpg'
    ]);
    expect(plan.map((operation) => operation.newTimeMs)).toEqual([
      startMs,
      startMs + 5000,
      startMs + 10000
    ]);
  });

  it('uses a one second interval when the requested interval is invalid', () => {
    const startMs = Date.UTC(2026, 5, 30, 8, 0, 0);
    const plan = buildFileTimePlan(items.slice(0, 2), {
      startMs,
      intervalSeconds: 0
    });

    expect(plan.map((operation) => operation.newTimeMs)).toEqual([
      startMs,
      startMs + 1000
    ]);
  });
});
