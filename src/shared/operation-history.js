export function getUndoableEntries(entries) {
  const { active } = replayHistory(entries);
  const newerPaths = new Set();
  const undoable = [];

  for (const { entry, paths } of [...active.values()].reverse()) {
    if (!paths.some((filePath) => newerPaths.has(filePath))) {
      undoable.push(entry);
    }
    for (const filePath of paths) {
      newerPaths.add(filePath);
    }
  }

  return undoable;
}

export function getUndoneOperationIds(entries) {
  return replayHistory(entries).undone;
}

function replayHistory(entries) {
  const active = new Map();
  const undone = new Set();

  for (const entry of Array.isArray(entries) ? [...entries].reverse() : []) {
    if (!['operation', 'time', 'undo'].includes(entry?.type) || typeof entry.id !== 'string' || !entry.id) {
      continue;
    }

    if (entry.count > 0 && entry.count !== entry.results?.length) continue;
    if (entry.type !== 'undo') {
      if (active.has(entry.id) || undone.has(entry.id)) continue;
      const data = entry.type === 'time' ? getTimeData(entry.results, 'previous') : getMoveData(entry.results);
      if (data) active.set(entry.id, { entry, ...data });
      continue;
    }

    const sourceId = entry.metadata?.sourceHistoryId;
    const source = active.get(sourceId);
    const inverse = source?.entry.type === 'time'
      ? getTimeData(entry.results, 'restored')
      : getMoveData(entry.results, true);
    if (!inverse) continue;
    // Earlier quick undos did not store the original history ID.
    const original = sourceId === undefined
      ? [...active.values()].reverse().find(({ signature }) => signature === inverse.signature)
      : source;

    if (original?.signature === inverse.signature) {
      active.delete(original.entry.id);
      undone.add(original.entry.id);
    }
  }

  return { active, undone };
}

function getTimeData(results, field) {
  if (!Array.isArray(results) || !results.length) return null;
  const paths = new Set();
  const snapshots = [];
  for (const result of results) {
    if (result?.ok !== true || typeof result.path !== 'string' || !result.path) return null;
    if (field === 'previous' && !Number.isFinite(result.newTimeMs)) return null;
    const key = getPathKey(result.path);
    const snapshot = result[field];
    const times = [snapshot?.createdAtMs, snapshot?.modifiedAtMs, snapshot?.accessedAtMs];
    if (paths.has(key) || !times.every(Number.isFinite)) return null;
    paths.add(key);
    snapshots.push([key, ...times]);
  }
  return { paths: [...paths], signature: getSignature(snapshots) };
}

function getMoveData(results, invert = false) {
  if (!Array.isArray(results) || !results.length) {
    return null;
  }

  const moves = [];
  const sources = new Set();
  const targets = new Set();
  for (const result of results) {
    if (result?.ok !== true || typeof result.from !== 'string' || !result.from ||
      typeof result.to !== 'string' || !result.to || result.from === result.to) {
      return null;
    }
    const source = getPathKey(result.from);
    const target = getPathKey(result.to);
    if (sources.has(source) || targets.has(target)) return null;
    sources.add(source);
    targets.add(target);
    moves.push(invert ? [result.to, result.from] : [result.from, result.to]);
  }
  return { paths: [...sources, ...targets], signature: getSignature(moves) };
}

export function getPathKey(filePath) {
  // Windows drive and UNC paths can be recorded with either type of slash.
  return /^(?:[a-z]:|\\\\|\/\/)/i.test(filePath) ? filePath.replaceAll('\\', '/').toLowerCase() : filePath;
}

function getSignature(moves) {
  return JSON.stringify(moves.map((move) => JSON.stringify(move)).sort());
}
