import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';

const windows = process.platform === 'win32';
const windowsEpochTicks = 116444736000000000n;
const millisecondsInNanoseconds = 1000000n;
const keys = ['createdAt', 'accessedAt', 'modifiedAt'];

export async function applyFileTimes(operations, options = {}) {
  const planned = await planChanges(operations, false);
  const appliedModifiedTimes = await writeChanges(planned);
  const results = planned.map(({ item, before, fileId }, index) => ({
    ok: true,
    path: item.path,
    name: item.name,
    newTimeMs: item.newTimeMs,
    previous: Object.fromEntries(keys.map(key => [`${key}Ms`, Number(before[key]) / 1e6])),
    previousTimeNs: Object.fromEntries(keys.map(key => [`${key}Ns`, String(before[key])])),
    fileId,
    appliedModifiedTimeNs: String(appliedModifiedTimes[index])
  }));
  return reportResults(results, 'time', options);
}

export async function undoFileTimes(results, options = {}) {
  const planned = await planChanges(results, true);
  await writeChanges(planned);
  const restored = planned.map(({ item, fileId }) => ({
    ok: true,
    path: item.path,
    restored: item.previous,
    fileId
  }));
  return reportResults(restored, 'undo', options);
}

function reportResults(results, phase, options) {
  for (const [index, result] of results.entries()) {
    try {
      options.onProgress?.({ phase, current: index + 1, total: results.length, path: result.path, newTimeMs: result.newTimeMs });
    } catch {
      // Losing a progress listener must not prevent saving the completed operation.
    }
  }
  return { ok: true, count: results.length, results };
}

async function planChanges(items, undoing) {
  if (!Array.isArray(items)) throw new Error('文件时间列表无效');

  const paths = new Set();
  const fileIds = new Set();
  const planned = [];

  for (const item of items) {
    if (typeof item?.path !== 'string' || !item.path || (undoing && item.ok !== true)) {
      throw new Error('文件时间记录无效');
    }
    const filePath = path.resolve(item.path);
    const pathKey = windows ? filePath.toLowerCase() : filePath;
    const nextTime = fromMilliseconds(item.newTimeMs);
    const target = undoing ? previousTimes(item) : { createdAt: nextTime, accessedAt: nextTime, modifiedAt: nextTime };

    const stats = await lstat(filePath, { bigint: true }).catch(error => {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new Error(`找不到文件：${item.path}`, { cause: error });
      throw error;
    });
    if (!stats.isFile()) throw new Error(`路径不是普通文件：${item.path}`);
    const fileId = getFileId(stats);
    if (paths.has(pathKey) || (fileId && fileIds.has(fileId))) {
      throw new Error(`同一文件出现在多条时间操作中：${item.path}`);
    }
    if (undoing && item.fileId && item.fileId !== fileId) {
      throw new Error(`文件已被替换或移动，请检查：${item.path}`);
    }

    const before = getTimes(stats);
    if (undoing) {
      const appliedTime = item.appliedModifiedTimeNs === undefined ? nextTime : fromRecordedNanoseconds(item.appliedModifiedTimeNs);
      // Older versions rounded to milliseconds when passing times to PowerShell.
      const tolerance = item.appliedModifiedTimeNs === undefined ? millisecondsInNanoseconds : 0n;
      if (!withinTolerance(before.modifiedAt, appliedTime, tolerance)) {
        throw new Error(`文件的修改时间已有变动，请检查：${item.path}`);
      }
    }

    paths.add(pathKey);
    if (fileId) fileIds.add(fileId);
    planned.push({ item, filePath, fileId, before, target });
  }
  return planned;
}

function previousTimes(item) {
  return Object.fromEntries(keys.map(key => {
    const legacyValue = fromMilliseconds(item.previous?.[`${key}Ms`]);
    const exactValue = item.previousTimeNs === undefined ? legacyValue : fromRecordedNanoseconds(item.previousTimeNs?.[`${key}Ns`]);
    return [key, exactValue];
  }));
}

function fromMilliseconds(value) {
  if (!Number.isFinite(value) || !Number.isFinite(new Date(value).getTime())) {
    throw new Error('文件时间无效');
  }
  const wholeMs = Math.trunc(value);
  return checkFileTime(BigInt(wholeMs) * millisecondsInNanoseconds + BigInt(Math.round((value - wholeMs) * 1e6)));
}

function fromRecordedNanoseconds(value) {
  if (typeof value !== 'string' || !/^-?\d{1,22}$/.test(value)) {
    throw new Error('原文件时间记录无效');
  }
  return checkFileTime(BigInt(value));
}

function checkFileTime(timeNs) {
  // Windows reserves an all-zero FILETIME and supports dates up to year 9999.
  if (windows && (toWindowsTicks(timeNs) <= 0n || timeNs >= 253402300800000000000n)) {
    throw new Error('文件时间超出 Windows 支持的范围');
  }
  return timeNs;
}

function withinTolerance(actual, expected, tolerance) {
  return actual >= expected - tolerance && actual <= expected + tolerance;
}

function getFileId(stats) {
  return stats.ino ? `${stats.dev}:${stats.ino}` : undefined;
}

function getTimes(stats) {
  return { createdAt: stats.birthtimeNs, accessedAt: stats.atimeNs, modifiedAt: stats.mtimeNs };
}

function toWindowsTicks(timeNs) {
  return timeNs / 100n + windowsEpochTicks;
}

async function writeChanges(planned) {
  if (!planned.length) return [];
  return windows ? writeWindowsChanges(planned) : writeUnixChanges(planned);
}

async function writeUnixChanges(planned) {
  const completed = [];
  try {
    for (const entry of planned) {
      const actualTime = await writeUnixChange(entry, entry.before.modifiedAt, entry.target);
      completed.push({ entry, actualTime });
    }
    return completed.map(({ actualTime }) => actualTime);
  } catch (error) {
    const rollbackErrors = [];
    for (const { entry, actualTime } of completed.reverse()) {
      try {
        await writeUnixChange(entry, actualTime, entry.before);
      } catch {
        rollbackErrors.push(entry.item.path);
      }
    }
    if (rollbackErrors.length) {
      throw new Error(`${error.message}\n以下文件的时间未能自动恢复：\n${rollbackErrors.join('\n')}`, { cause: error });
    }
    throw error;
  }
}

async function writeUnixChange(entry, expectedModified, target) {
  const handle = await open(entry.filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile() || (entry.fileId && entry.fileId !== getFileId(stats)) || stats.mtimeNs !== expectedModified) {
      throw new Error(`文件已被替换或修改，请检查：${entry.item.path}`);
    }
    await handle.utimes(Number(target.accessedAt) / 1e9, Number(target.modifiedAt) / 1e9);
    return (await handle.stat({ bigint: true })).mtimeNs;
  } finally {
    await handle.close();
  }
}

function writeWindowsChanges(planned) {
  const input = planned.map(({ filePath, fileId, before, target }) => ({
    path: path.toNamespacedPath(filePath),
    fileId: fileId ?? '',
    modifiedBefore: String(toWindowsTicks(before.modifiedAt)),
    target: keys.map(key => String(toWindowsTicks(target[key])))
  }));

  return new Promise((resolve, reject) => {
    const args = ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encodedWindowsScript];
    const maxBuffer = 1024 * 1024 + input.reduce((bytes, item) => bytes + Buffer.byteLength(item.path, 'utf8') + 64, 0);
    const child = execFile('powershell.exe', args, { windowsHide: true, maxBuffer }, (error, stdout, stderr) => {
      if (error) {
        const message = stderr.trim().replaceAll('\\\\?\\UNC\\', '\\\\').replaceAll('\\\\?\\', '');
        reject(new Error(message || '无法修改 Windows 文件时间', { cause: error }));
        return;
      }
      try {
        const times = stdout.trim().split(/\r?\n/).map(value => (BigInt(value) - windowsEpochTicks) * 100n);
        if (times.length !== planned.length) throw new Error('无法读取写入后的文件时间');
        resolve(times);
      } catch (parseError) {
        reject(parseError);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input), 'utf8');
  });
}

// Read literal paths and timestamps as UTF-8 JSON on stdin. The fixed script
// opens each file once to confirm its identity and write all three UTC times.
const encodedWindowsScript = Buffer.from(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class OrganizerFileTimes {
    [StructLayout(LayoutKind.Sequential)]
    struct FileTime {
        public uint Low, High;
        public long Ticks { get { return ((long)High << 32) | Low; } }
        public FileTime(long ticks) { Low = (uint)ticks; High = (uint)(ticks >> 32); }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FileInfo {
        public uint Attributes;
        public FileTime Created, Accessed, Modified;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        public string Id { get { return Volume + ":" + (((ulong)IndexHigh << 32) | IndexLow); } }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetFileTime(SafeFileHandle handle, ref FileTime created, ref FileTime accessed, ref FileTime modified);

    public static long[] Change(string path, string expectedId, long expectedModified, long[] target) {
        // Open for reading and writing attributes without following a reparse point.
        using (var handle = CreateFile(path, 0x180, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            FileInfo previous;
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out previous))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if ((previous.Attributes & 0x410) != 0 || (expectedId.Length > 0 && previous.Id != expectedId))
                throw new IOException("文件已被替换或移动");
            if (previous.Modified.Ticks != expectedModified)
                throw new IOException("文件的修改时间已有变动");

            var created = new FileTime(target[0]);
            var accessed = new FileTime(target[1]);
            var modified = new FileTime(target[2]);
            if (!SetFileTime(handle, ref created, ref accessed, ref modified))
                throw new Win32Exception(Marshal.GetLastWin32Error());

            FileInfo actual;
            long actualModified = GetFileInformationByHandle(handle, out actual) ? actual.Modified.Ticks : target[2];
            return new[] { previous.Created.Ticks, previous.Accessed.Ticks, previous.Modified.Ticks, actualModified };
        }
    }
}
'@
$completed = [Collections.Generic.List[object]]::new()
try {
    $items = $reader.ReadToEnd() | ConvertFrom-Json
    foreach ($item in $items) {
        $previous = [OrganizerFileTimes]::Change($item.path, $item.fileId, [long]$item.modifiedBefore, [long[]]$item.target)
        $completed.Add(@{path = $item.path; id = $item.fileId; previous = $previous})
    }
    foreach ($saved in $completed) { [Console]::WriteLine($saved.previous[3]) }
} catch {
    [Console]::Error.WriteLine($_.Exception.GetBaseException().Message + '：' + $item.path)
    for ($i = $completed.Count - 1; $i -ge 0; $i--) {
        $saved = $completed[$i]
        try {
            [void] [OrganizerFileTimes]::Change($saved.path, $saved.id, $saved.previous[3], $saved.previous[0..2])
        } catch {
            [Console]::Error.WriteLine('以下文件的时间未能自动恢复：' + $saved.path)
        }
    }
    exit 1
}
`, 'utf16le').toString('base64');
