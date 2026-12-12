import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourcePackage = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
const version = sourcePackage.releaseVersion;
const archiveArgument = process.argv.slice(2).find(argument => argument !== '--keep-extracted');
const archivePath = path.resolve(archiveArgument || path.join(projectRoot, 'dist', `FileOrganizer-V${version}-win-x64.zip`));
const keepExtracted = process.argv.includes('--keep-extracted');
const verificationRoot = await mkdtemp(path.join(tmpdir(), 'file-organizer-verify-'));

function isInside(parent, target) {
  const relative = path.relative(parent, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function quotePowerShellString(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

try {
  assert(!isInside(projectRoot, verificationRoot), 'Verify releases outside the source checkout');
  await execFileAsync('powershell.exe', ['-NoProfile', '-Command',
    `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory(${quotePowerShellString(archivePath)}, ${quotePowerShellString(verificationRoot)})`
  ], { windowsHide: true });

  const packageDirectoryName = `文件整理-v${version}`;
  assert.deepEqual(await readdir(verificationRoot), [packageDirectoryName], 'ZIP must contain one versioned app folder');
  const packageDirectory = path.join(verificationRoot, packageDirectoryName);
  const executables = (await readdir(packageDirectory)).filter(name => name.endsWith('.exe'));
  assert.deepEqual(executables, [`文件整理-v${version}.exe`], 'ZIP must contain only the current app executable');
  const appDirectory = path.join(packageDirectory, 'resources', 'app');
  const packagedManifest = JSON.parse(await readFile(path.join(appDirectory, 'package.json'), 'utf8'));
  assert.equal(packagedManifest.version, sourcePackage.version);
  assert.equal(packagedManifest.releaseVersion, version);
  assert.equal(packagedManifest.main, sourcePackage.main);
  await readFile(path.join(appDirectory, packagedManifest.main));
  await readFile(path.join(appDirectory, 'dist', 'renderer', 'index.html'));

  // Run ESM imports from the extracted app, with its own module search path.
  const smokePath = path.join(appDirectory, '.release-verification.mjs');
  const workbookPath = path.join(appDirectory, '.release-verification.xlsx');
  const smokeSource = `
import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import exifr from 'exifr';
import XLSX from 'xlsx';
import { readRenameWorkbook, writeRenameWorkbook } from './electron/excel-workbook.js';
const appDirectory = await realpath(process.cwd());
const require = createRequire(import.meta.url);
for (const dependency of ['exifr', 'xlsx']) {
  const entry = await realpath(require.resolve(dependency));
  const relative = path.relative(appDirectory, entry);
  assert(!relative.startsWith('..') && !path.isAbsolute(relative), dependency + ' must be bundled');
}
assert.equal(typeof exifr.parse, 'function');
assert.equal(typeof XLSX.readFile, 'function');
await exifr.parse(await readFile('assets/app-icon.png'));
await writeRenameWorkbook('.release-verification.xlsx', [{
  path: 'C:/Photos/IMG_0001.JPG', directory: 'C:/Photos', name: 'IMG_0001.JPG', ext: '.jpg', size: 1234, type: 'image'
}]);
const rows = await readRenameWorkbook('.release-verification.xlsx');
assert.equal(rows.length, 1);
assert.equal(rows[0]['文件名'], 'IMG_0001');
assert.equal(rows[0]['大小'], 1234);
console.log('Isolated ZIP verified: ESM dependencies, photo parsing and Excel roundtrip passed.');
`;
  try {
    await writeFile(smokePath, smokeSource, 'utf8');
    const result = await execFileAsync(process.execPath, [smokePath], { cwd: appDirectory, windowsHide: true });
    process.stdout.write(result.stdout);
  } finally {
    await rm(smokePath, { force: true });
    await rm(workbookPath, { force: true });
  }
  console.log(`Verified release archive: ${archivePath}`);
  if (keepExtracted) console.log(`Verified app directory: ${packageDirectory}`);
} finally {
  if (!keepExtracted && isInside(tmpdir(), verificationRoot)) {
    await rm(verificationRoot, { recursive: true, force: true });
  }
}
