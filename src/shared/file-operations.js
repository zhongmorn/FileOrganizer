import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, realpath, rename, rmdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

export async function validateOperationConflicts(operations) {
  const conflicts = await findTargetConflicts(getActionableOperations(operations));
  return { ok: conflicts.length === 0, conflictCount: conflicts.length, conflicts };
}

export async function executeOperations(operations, options = {}) {
  return moveBatch(getActionableOperations(operations), 'execute', options);
}

export async function undoOperations(results, options = {}) {
  const completed = Array.isArray(results)
    ? results.filter((operation) => operation?.ok && operation.from && operation.to)
    : [];
  const allowedDirectories = targetAncestors(completed);
  const reversed = completed.reverse().map(({ from, to, fileId }) => ({ from: to, to: from, fileId }));
  const result = await moveBatch(reversed, 'undo', options);
  const removedDirectoryCount = await removeCreatedDirectories(options.createdDirectories, allowedDirectories);
  return { ...result, removedDirectoryCount };
}

async function moveBatch(operations, phase, options) {
  const sources = new Set();
  const targets = new Set(operations.map(({ to }) => normalizePath(to)));
  const checkedDirectories = new Set();
  const planned = [];
  for (const operation of operations) {
    const source = normalizePath(operation.from);
    if (sources.has(source)) {
      throw new Error(`同一文件出现在多条操作中：${operation.from}`);
    }
    sources.add(source);
    const sourceStats = await readPathStats(operation.from);
    if (!sourceStats?.isFile()) {
      throw new Error(`找不到要${phase === 'undo' ? '撤销' : '处理'}的文件：${operation.from}`);
    }
    const sourceFileId = getFileId(sourceStats);
    assertSameFile(operation.from, operation.fileId, sourceFileId);
    await validateTargetDirectory(path.dirname(path.resolve(operation.to)), targets, checkedDirectories);
    planned.push({ ...operation, sourceFileId });
  }

  const conflicts = await findTargetConflicts(planned);
  if (conflicts.length) {
    if (phase === 'undo') {
      throw new Error(`无法撤销，原路径已有文件或重复：${conflicts[0].to}`);
    }
    throw new Error(`发现 ${conflicts.length} 个目标文件冲突，请先处理：${conflicts[0].to}`);
  }

  const stageDirectories = new Map();
  const readyDirectories = new Set();
  const createdDirectories = [];
  const staged = [];
  const results = [];
  let completed = false;
  try {
    // Move every source aside first so swaps and chains have free destinations.
    for (const operation of planned) {
      const parent = path.dirname(path.resolve(operation.from));
      const key = normalizePath(parent);
      if (!stageDirectories.has(key)) {
        stageDirectories.set(key, await mkdtemp(path.join(parent, '.file-organizer-')));
      }
      const temporaryPath = path.join(stageDirectories.get(key), String(staged.length));
      await rename(operation.from, temporaryPath);
      const entry = { ...operation, temporaryPath, published: false };
      staged.push(entry);
      entry.stagedId = getFileId(await readPathStats(temporaryPath));
      assertSameFile(operation.from, operation.sourceFileId, entry.stagedId);
    }

    for (const entry of staged) {
      await ensureDestinationDirectory(path.dirname(path.resolve(entry.to)), readyDirectories, createdDirectories);
      entry.outputId = await publishFile(entry.temporaryPath, entry.to, entry.sourceFileId);
      entry.published = true;
      const result = { from: entry.from, to: entry.to, ok: true };
      if (entry.outputId) {
        result.fileId = entry.outputId;
      }
      if (phase === 'execute' && entry.sourceFileId && entry.sourceFileId !== entry.outputId) {
        result.sourceFileId = entry.sourceFileId;
      }
      results.push(result);
      options.onProgress?.({ phase, current: results.length, total: staged.length, from: entry.from, to: entry.to });
    }
    completed = true;
  } catch (error) {
    const failures = await rollbackMoves(staged);
    if (failures.length) {
      throw new Error(`${error.message}\n以下文件未能自动恢复，请检查所列路径：\n${failures.join('\n')}`, { cause: error });
    }
    throw error;
  } finally {
    if (completed) {
      for (const { temporaryPath, stagedId } of staged) {
        await removeStagedFile(temporaryPath, stagedId).catch(() => {});
      }
    }
    // A nonempty staging directory holds files that could not be restored safely.
    await Promise.allSettled([...stageDirectories.values()].map((directory) => rmdir(directory)));
    if (!completed) {
      await removeCreatedDirectories(createdDirectories, targetAncestors(planned));
    }
  }

  const result = { ok: true, count: results.length, results };
  if (phase === 'execute' && createdDirectories.length > 0) {
    result.createdDirectories = createdDirectories;
  }
  return result;
}

async function rollbackMoves(staged) {
  const failures = [];
  // Empty all completed destinations before restoring original paths, which can overlap.
  for (const entry of [...staged].reverse()) {
    if (entry.published) {
      try {
        const stats = await readPathStats(entry.to);
        if (stats) {
          if (!entry.outputId) {
            throw new Error('无法确认当前文件的身份');
          }
          assertSameFile(entry.to, entry.outputId, getFileId(stats));
          await unlink(entry.to);
        }
      } catch (error) {
        failures.push(`${entry.to} → ${entry.from} (${error.message})`);
      }
    }
  }

  for (const entry of staged) {
    try {
      await publishFile(entry.temporaryPath, entry.from, entry.stagedId);
      await removeStagedFile(entry.temporaryPath, entry.stagedId);
    } catch (error) {
      failures.push(`${entry.temporaryPath} → ${entry.from} (${error.message})`);
    }
  }
  return failures;
}

async function publishFile(from, to, expectedId) {
  const sourceStats = await readPathStats(from);
  if (!sourceStats?.isFile()) {
    throw new Error(`找不到要移动的文件：${from}`);
  }
  const sourceId = getFileId(sourceStats);
  assertSameFile(from, expectedId, sourceId);

  // rename can overwrite a path that was created after preflight. Exclusive links
  // preserve same-volume file IDs, while exclusive copy supports other volumes.
  let linked = true;
  try {
    await link(from, to);
  } catch (error) {
    if (!['EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EMLINK', 'EINVAL'].includes(error.code)) {
      throw error;
    }
    await copyFile(from, to, constants.COPYFILE_EXCL);
    linked = false;
  }

  const outputStats = await readPathStats(to);
  if (!outputStats?.isFile()) {
    throw new Error(`找不到刚写入的文件：${to}`);
  }
  const outputId = getFileId(outputStats);
  if (linked) {
    assertSameFile(to, sourceId, outputId);
  }
  return outputId;
}

async function removeStagedFile(filePath, fileId) {
  const stats = await readPathStats(filePath);
  if (stats) {
    assertSameFile(filePath, fileId, getFileId(stats));
    await unlink(filePath);
  }
}

async function findTargetConflicts(operations) {
  const sourcePaths = new Set(operations.map(({ from }) => normalizePath(from)));
  const targetPaths = new Set();
  const conflicts = [];
  for (const { from, to, oldName, newName } of operations) {
    const target = normalizePath(to);
    if (targetPaths.has(target) || (!sourcePaths.has(target) && await readPathStats(to))) {
      conflicts.push({ from, to, oldName, newName });
    }
    targetPaths.add(target);
  }
  return conflicts;
}

async function validateTargetDirectory(directory, targets, checked) {
  const key = normalizePath(directory);
  if (checked.has(key)) {
    return;
  }
  if (targets.has(key)) {
    throw new Error(`目标文件同时被用作目录：${directory}`);
  }
  try {
    if (!(await stat(directory)).isDirectory()) {
      throw new Error(`目标目录已被文件占用：${directory}`);
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) {
      throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw error;
    }
    await validateTargetDirectory(parent, targets, checked);
  }
  checked.add(key);
}

async function ensureDestinationDirectory(directory, readyDirectories, createdDirectories) {
  const key = normalizePath(directory);
  if (readyDirectories.has(key)) {
    return;
  }

  const parent = path.dirname(directory);
  if (!(await readPathStats(directory)) && parent !== directory) {
    await ensureDestinationDirectory(parent, readyDirectories, createdDirectories);
    try {
      // A successful, nonrecursive mkdir is the proof that this operation created it.
      await mkdir(directory);
      const fileId = await readDirectoryId(directory).catch(() => null);
      if (fileId) {
        createdDirectories.push({ path: directory, fileId });
      }
      readyDirectories.add(key);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    }
  }

  if (!(await stat(directory)).isDirectory()) {
    throw new Error(`目标目录已被文件占用：${directory}`);
  }
  readyDirectories.add(key);
}

function targetAncestors(operations) {
  const directories = new Set();
  for (const { to } of operations) {
    let directory = path.dirname(path.resolve(to));
    while (directory !== path.dirname(directory)) {
      const key = normalizePath(directory);
      if (directories.has(key)) {
        break;
      }
      directories.add(key);
      directory = path.dirname(directory);
    }
  }
  return directories;
}

async function removeCreatedDirectories(records, allowedDirectories) {
  if (!Array.isArray(records)) {
    return 0;
  }

  const candidates = new Map();
  for (const record of records) {
    if (typeof record?.path !== 'string' || !path.isAbsolute(record.path) || typeof record.fileId !== 'string') {
      continue;
    }
    const directory = path.resolve(record.path);
    const key = normalizePath(directory);
    if (allowedDirectories.has(key)) {
      candidates.set(key, { path: directory, fileId: record.fileId });
    }
  }

  let removed = 0;
  // Every child path is longer than its parent, so subfolders are removed first.
  for (const entry of [...candidates.values()].sort((a, b) => b.path.length - a.path.length)) {
    try {
      if (await readDirectoryId(entry.path) === entry.fileId) {
        // rmdir refuses nonempty directories, including those containing hidden files.
        await rmdir(entry.path);
        removed += 1;
      }
    } catch {
      // Folder cleanup is best effort and must not invalidate the file operation.
    }
  }
  return removed;
}

async function readDirectoryId(directory) {
  const stats = await readPathStats(directory);
  const fileId = stats?.isDirectory() && getFileId(stats);
  if (!fileId || !stats.birthtimeNs || normalizePath(await realpath(directory)) !== normalizePath(directory)) {
    return null;
  }
  return `${fileId}:${stats.birthtimeNs}`;
}

async function readPathStats(filePath) {
  try {
    return await lstat(filePath, { bigint: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) {
      return null;
    }
    throw error;
  }
}

function getFileId(fileStats) {
  return fileStats?.ino ? `${fileStats.dev}:${fileStats.ino}` : undefined;
}

function assertSameFile(filePath, expectedId, actualId) {
  if (expectedId && expectedId !== actualId) {
    throw new Error(`文件已被替换或移动，请检查：${filePath}`);
  }
}

function getActionableOperations(operations) {
  return Array.isArray(operations)
    ? operations.filter((operation) => operation?.changed && operation.from && operation.to)
    : [];
}

function normalizePath(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
