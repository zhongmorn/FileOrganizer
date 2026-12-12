import { cp, mkdtemp, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDirectory = path.join(projectRoot, 'dist');
const distResourcesDirectory = path.join(distDirectory, 'resources');
const distAppDirectory = path.join(distResourcesDirectory, 'app');
const obsoleteDesktopDirectory = path.join(distDirectory, 'desktop');
const builderDesktopDirectory = path.join(distDirectory, 'win-unpacked');
const obsoleteRendererDirectory = path.join(distDirectory, 'renderer');
const sourcePackagePath = path.join(projectRoot, 'package.json');
const sourcePackageJson = JSON.parse(await readFile(sourcePackagePath, 'utf8'));
const releaseVersion = sourcePackageJson.releaseVersion || sourcePackageJson.version;
const releaseLabel = `V${releaseVersion}`;
const desktopExecutableName = `\u6587\u4ef6\u6574\u7406-v${releaseVersion}.exe`;
const releaseArchiveName = `FileOrganizer-${releaseLabel}-win-x64.zip`;
const releasePackageDirectoryName = `\u6587\u4ef6\u6574\u7406-v${releaseVersion}`;
const builderDesktopExecutableName = '\u6587\u4ef6\u6574\u7406.exe';
const legacyDesktopExecutableNames = [builderDesktopExecutableName, 'ChronoFile.exe', '\u76f8\u518c\u7ba1\u7406.exe'];
const desktopExecutable = path.join(distDirectory, desktopExecutableName);
const releaseArchive = path.join(distDirectory, releaseArchiveName);
const legacyDistExecutables = legacyDesktopExecutableNames.map((name) => path.join(distDirectory, name));
const rendererDirectory = path.join(projectRoot, 'dist', 'renderer');
const runtimeDependencies = ['exifr', 'xlsx'];

function isInside(parent, target) {
  const relative = path.relative(parent, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function assertDirectory(directory, label) {
  if (!existsSync(directory) || !(await stat(directory)).isDirectory()) {
    throw new Error(`${label} does not exist: ${directory}`);
  }
}

async function assertFile(filePath, label) {
  if (!existsSync(filePath) || !(await stat(filePath)).isFile()) {
    throw new Error(`${label} does not exist: ${filePath}`);
  }
}

async function validatePackagedApp(appDirectory) {
  const packagePath = path.join(appDirectory, 'package.json');
  await assertFile(packagePath, 'packaged app manifest');
  const packageJson = JSON.parse(await readFile(packagePath, 'utf8'));
  if (packageJson.main !== 'electron/main.js') {
    throw new Error(`package.json main must be electron/main.js, got: ${packageJson.main}`);
  }
  await assertFile(path.join(appDirectory, packageJson.main), 'packaged app entrypoint');
  await assertFile(path.join(appDirectory, 'dist', 'renderer', 'index.html'), 'packaged renderer');

  const packagedRequire = createRequire(packagePath);
  const resolvedAppDirectory = await realpath(appDirectory);
  for (const dependency of runtimeDependencies) {
    const dependencyPath = await realpath(packagedRequire.resolve(dependency));
    if (!isInside(resolvedAppDirectory, dependencyPath)) {
      throw new Error(`Runtime dependency ${dependency} resolves outside the packaged app: ${dependencyPath}`);
    }
    // Loading also checks that the dependency's own dependencies were packaged.
    packagedRequire(dependency);
  }
}

function quotePowerShellString(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

async function compressDirectory(sourceDirectory, archivePath) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `[System.IO.Compression.ZipFile]::CreateFromDirectory(${quotePowerShellString(sourceDirectory)}, ${quotePowerShellString(archivePath)}, [System.IO.Compression.CompressionLevel]::Optimal, $true, [System.Text.Encoding]::UTF8)`
  ].join('; ');

  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { windowsHide: true, maxBuffer: 1024 * 1024 * 10 }
  );
}

async function createReleaseArchive(archivePath) {
  const stageRoot = await mkdtemp(path.join(tmpdir(), 'file-organizer-release-'));
  const stagePackageDirectory = path.join(stageRoot, releasePackageDirectoryName);

  try {
    await cp(builderDesktopDirectory, stagePackageDirectory, { recursive: true });
    await rename(
      path.join(stagePackageDirectory, builderDesktopExecutableName),
      path.join(stagePackageDirectory, desktopExecutableName)
    );

    await assertFile(path.join(stagePackageDirectory, desktopExecutableName), 'release package exe');
    await validatePackagedApp(path.join(stagePackageDirectory, 'resources', 'app'));
    await rm(archivePath, { force: true });
    await compressDirectory(stagePackageDirectory, archivePath);
  } finally {
    if (isInside(tmpdir(), stageRoot)) {
      await rm(stageRoot, { recursive: true, force: true });
    }
  }
}

function assertInsideDist(target, action) {
  const resolvedDist = path.resolve(distDirectory);
  const resolvedTarget = path.resolve(target);
  if (!isInside(resolvedDist, resolvedTarget)) {
    throw new Error(`Refusing to ${action} outside dist: ${resolvedTarget}`);
  }
  return resolvedTarget;
}

await assertDirectory(rendererDirectory, 'renderer build directory');
await assertDirectory(builderDesktopDirectory, 'electron-builder output directory');
await assertFile(path.join(builderDesktopDirectory, builderDesktopExecutableName), 'electron-builder exe');
await validatePackagedApp(path.join(builderDesktopDirectory, 'resources', 'app'));

const resolvedResources = assertInsideDist(distResourcesDirectory, 'replace');
const resolvedObsoleteDesktop = assertInsideDist(obsoleteDesktopDirectory, 'delete');
const resolvedBuilderDesktop = assertInsideDist(builderDesktopDirectory, 'delete');
const resolvedObsoleteRenderer = assertInsideDist(obsoleteRendererDirectory, 'delete');
const resolvedLegacyExecutables = legacyDistExecutables
  .filter((filePath) => path.resolve(filePath) !== path.resolve(desktopExecutable))
  .map((filePath) => assertInsideDist(filePath, 'delete'));
const resolvedReleaseArchive = assertInsideDist(releaseArchive, 'write');

await rm(resolvedObsoleteDesktop, { recursive: true, force: true });
await rm(resolvedResources, { recursive: true, force: true });
await cp(builderDesktopDirectory, distDirectory, { recursive: true, force: true });
await cp(path.join(distDirectory, builderDesktopExecutableName), desktopExecutable, { force: true });

for (const legacyExecutable of resolvedLegacyExecutables) {
  await rm(legacyExecutable, { force: true });
}

await rm(resolvedObsoleteRenderer, { recursive: true, force: true });
await createReleaseArchive(resolvedReleaseArchive);
await rm(resolvedBuilderDesktop, { recursive: true, force: true });

await assertFile(desktopExecutable, 'dist root exe');
await assertFile(resolvedReleaseArchive, 'release archive');
await assertFile(path.join(distAppDirectory, sourcePackageJson.main), 'dist app entrypoint');

console.log(`Desktop app generated: ${desktopExecutable}`);
console.log(`Desktop release archive generated: ${resolvedReleaseArchive}`);
