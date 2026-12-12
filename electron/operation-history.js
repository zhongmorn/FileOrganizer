import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const defaultLimit = 60;
const pendingWrites = new Map();

export async function readOperationHistory(historyFile) {
  try {
    return await readHistoryFile(historyFile);
  } catch {
    return { entries: [] };
  }
}

async function readHistoryFile(historyFile) {
  try {
    const payload = JSON.parse(await readFile(historyFile, 'utf8'));
    if (!Array.isArray(payload?.entries)) {
      throw new Error('操作历史文件格式无效');
    }
    return { entries: payload.entries };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { entries: [] };
    }
    throw error;
  }
}

export function createHistoryEntry(entry) {
  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    type: entry.type || 'operation',
    label: entry.label || '文件操作',
    count: Number(entry.count) || 0,
    results: Array.isArray(entry.results) ? entry.results : [],
    metadata: entry.metadata ?? {}
  };
}

export async function appendOperationHistory(historyFile, entry, options = {}) {
  const resolvedFile = path.resolve(historyFile);
  const previousWrite = pendingWrites.get(resolvedFile) ?? Promise.resolve();
  const write = previousWrite.catch(() => {}).then(() => writeHistoryEntry(resolvedFile, entry, options));
  pendingWrites.set(resolvedFile, write);
  try {
    return await write;
  } finally {
    if (pendingWrites.get(resolvedFile) === write) {
      pendingWrites.delete(resolvedFile);
    }
  }
}

async function writeHistoryEntry(historyFile, entry, options) {
  const limit = Math.max(1, Number(options.limit) || defaultLimit);
  const history = await readHistoryFile(historyFile);
  const normalizedEntry = createHistoryEntry(entry);
  const entries = [normalizedEntry, ...history.entries].slice(0, limit);
  const directory = path.dirname(historyFile);
  await mkdir(directory, { recursive: true });
  const temporaryFile = path.join(directory, `.${path.basename(historyFile)}-${normalizedEntry.id}.tmp`);

  try {
    await writeFile(temporaryFile, `${JSON.stringify({ entries }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await rename(temporaryFile, historyFile);
  } catch (error) {
    await rm(temporaryFile, { force: true }).catch(() => {});
    throw error;
  }
  return normalizedEntry;
}
