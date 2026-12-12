import { executeOperations, undoOperations } from '../src/shared/file-operations.js';
import { getPathKey, getUndoableEntries } from '../src/shared/operation-history.js';
import { appendOperationHistory, createHistoryEntry, readOperationHistory } from './operation-history.js';
import { applyFileTimes, undoFileTimes } from './file-time.js';

// A round trip to another drive creates a new file ID. Follow only verified
// restores of the same path and ID when undoing an earlier rename.
function currentResults(entry, entries) {
  const byPath = new Map(entry.results.map(result => [getPathKey(entry.type === 'time' ? result.path : result.to), result]));
  for (const newer of entries.slice(0, entries.indexOf(entry)).reverse()) {
    if (newer?.type !== 'undo' || !Array.isArray(newer.results)) continue;
    for (const restored of newer.results) {
      if (typeof restored?.to !== 'string' || !restored.previousFileId) continue;
      const key = getPathKey(restored.to);
      const previous = byPath.get(key);
      if (previous?.fileId && restored.previousFileId === previous.fileId && restored.fileId) {
        byPath.set(key, { ...previous, fileId: restored.fileId });
      }
    }
  }
  return [...byPath.values()];
}

export function createFileActions(historyFile) {
  let busy = false;
  let sessionEntries;

  async function getHistory() {
    if (sessionEntries) return { entries: sessionEntries, sessionOnly: true };
    return readOperationHistory(historyFile);
  }

  async function changeFiles(task) {
    if (busy) throw new Error('正在处理文件，请等当前操作完成');
    busy = true;
    try {
      const { entries } = await getHistory();
      const { result, entry } = await task(entries);
      if (!result.count) return result;

      const record = { ...entry, count: result.count, results: result.results };
      if (!sessionEntries) {
        try {
          const saved = await appendOperationHistory(historyFile, record);
          return { ...result, historyId: saved.id };
        } catch {
          // Files have already changed. Keep undo usable even on a read-only profile.
          sessionEntries = entries;
        }
      }
      const saved = createHistoryEntry(record);
      sessionEntries = [saved, ...sessionEntries].slice(0, 60);
      return { ...result, historyId: saved.id, sessionOnly: true };
    } finally {
      busy = false;
    }
  }

  return {
    get isBusy() {
      return busy;
    },
    getHistory,
    execute(operations, metadata, options) {
      return changeFiles(async () => {
        const result = await executeOperations(operations, options);
        const details = { mode: metadata?.mode || 'operation' };
        if (result.createdDirectories?.length) details.createdDirectories = result.createdDirectories;
        return {
          result,
          entry: { type: 'operation', label: metadata?.label || '文件操作', metadata: details }
        };
      });
    },
    undo(historyId, options) {
      return changeFiles(async entries => {
        const source = getUndoableEntries(entries).find(entry => entry.id === historyId);
        if (!source) throw new Error('这次操作已撤销或有后续改动，请刷新操作历史');
        const operations = currentResults(source, entries);
        const metadata = { sourceHistoryId: source.id };
        if (source.type === 'time') {
          return {
            result: await undoFileTimes(operations, options),
            entry: { type: 'undo', label: '恢复文件时间', metadata }
          };
        }
        const result = await undoOperations(operations, {
          ...options,
          createdDirectories: source.metadata?.createdDirectories
        });
        if (result.removedDirectoryCount) metadata.removedDirectoryCount = result.removedDirectoryCount;
        const priorIds = new Map(source.results.map(item => [item.from, item.sourceFileId || item.fileId]));
        for (const restored of result.results) {
          const previousId = priorIds.get(restored.to);
          if (previousId && restored.fileId && previousId !== restored.fileId) {
            restored.previousFileId = previousId;
          }
        }
        return {
          result,
          entry: { type: 'undo', label: '撤销操作', metadata }
        };
      });
    },
    setTimes(operations, options) {
      return changeFiles(async () => ({
        result: await applyFileTimes(operations, options),
        entry: { type: 'time', label: '一键改时间' }
      }));
    }
  };
}
