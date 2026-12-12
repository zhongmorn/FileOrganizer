import { sortMediaByTime } from './media-time.js';
import { getPathKey } from './operation-history.js';

// Re-reading image or video metadata immediately after undo can change access times.
export function updateMediaTimes(items, results, remaining = []) {
  const updates = new Map(results.map(result => [getPathKey(result.path), result]));
  const earlierTimes = new Map();
  for (const entry of remaining) {
    if (entry.type !== 'time') continue;
    for (const result of entry.results) earlierTimes.set(getPathKey(result.path), result.newTimeMs);
  }
  return items.map(item => {
    const key = getPathKey(item.path);
    const change = updates.get(key);
    if (!change) return item;
    const { newTimeMs, restored } = change;
    const embedded = item.embeddedTime ?? (['照片拍摄时间', '视频创建时间'].includes(item.takenAtSource)
      ? { takenAtMs: item.takenAtMs, takenAtSource: item.takenAtSource }
      : undefined);
    if (restored) {
      const display = earlierTimes.get(key) === restored.modifiedAtMs
        ? { takenAtMs: restored.modifiedAtMs, takenAtSource: '手动设置时间' }
        : embedded ?? { takenAtMs: restored.modifiedAtMs, takenAtSource: '文件修改时间' };
      return { ...item, ...restored, ...display };
    }
    return {
      ...item, embeddedTime: embedded,
      createdAtMs: newTimeMs, modifiedAtMs: newTimeMs, accessedAtMs: newTimeMs,
      takenAtMs: newTimeMs, takenAtSource: '手动设置时间'
    };
  });
}

export function buildFileTimePlan(items, options = {}) {
  const startMs = Number.isFinite(options.startMs) ? options.startMs : Date.now();
  const intervalSeconds = Math.max(1, Number(options.intervalSeconds) || 1);
  const intervalMs = intervalSeconds * 1000;

  return sortMediaByTime(Array.isArray(items) ? items : []).map((item, index) => ({
    path: item.path,
    name: item.name,
    oldTimeMs: item.takenAtMs ?? item.modifiedAtMs ?? item.createdAtMs,
    newTimeMs: startMs + index * intervalMs
  }));
}
