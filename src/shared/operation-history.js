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
    if ((entry?.type !== 'operation' && entry?.type !== 'undo') || typeof entry.id !== 'string' || !entry.id) {
      continue;
    }

    const moves = getMoves(entry.results);
    if (!moves) {
      continue;
    }

    if (entry.type === 'operation') {
      if (!active.has(entry.id) && !undone.has(entry.id)) {
        active.set(entry.id, {
          entry,
          paths: moves.flat().map(getPathKey),
          signature: getSignature(moves)
        });
      }
      continue;
    }

    const inverseSignature = getSignature(moves.map(([from, to]) => [to, from]));
    const sourceId = entry.metadata?.sourceHistoryId;
    // Earlier quick undos did not store the original history ID.
    const original = sourceId === undefined
      ? [...active.values()].reverse().find(({ signature }) => signature === inverseSignature)
      : active.get(sourceId);

    if (original?.signature === inverseSignature) {
      active.delete(original.entry.id);
      undone.add(original.entry.id);
    }
  }

  return { active, undone };
}

function getMoves(results) {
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
    moves.push([result.from, result.to]);
  }
  return moves;
}

function getPathKey(filePath) {
  // Windows drive and UNC paths can be recorded with either type of slash.
  return /^(?:[a-z]:|\\\\|\/\/)/i.test(filePath) ? filePath.replaceAll('\\', '/').toLowerCase() : filePath;
}

function getSignature(moves) {
  return JSON.stringify(moves.map((move) => JSON.stringify(move)).sort());
}
