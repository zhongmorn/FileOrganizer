import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagedAppDirectory = resolve(projectRoot, 'dist/resources/app');

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function fileHash(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

describe('desktop package entrypoint', () => {
  it('builds the runnable desktop app into the dist root', () => {
    const sourcePackage = readJson(resolve(projectRoot, 'package.json'));
    const sourceMainPath = resolve(projectRoot, sourcePackage.main);

    expect(sourcePackage.main).toBe('electron/main.js');
    expect(existsSync(sourceMainPath)).toBe(true);
    expect(sourcePackage.name).toBe('file-organizer');
    expect(sourcePackage.scripts.desktop).toBe(`.\\dist\\文件整理-v${sourcePackage.releaseVersion}.exe`);
    // Same-day Windows builds append a fourth component to the package version.
    const [year, month, day, revision] = sourcePackage.releaseVersion.split('.');
    expect(sourcePackage.releaseVersion).toMatch(/^\d{2}\.\d{2}\.\d{2}(?:\.[1-9]\d*)?$/);
    expect(sourcePackage.version).toBe([year, month, day].map(Number).join('.'));
    expect(sourcePackage.build.buildNumber).toBe(revision);
    expect(sourcePackage.scripts['build:desktop']).toBe(
      'pnpm run build && pnpm exec electron-builder --win dir --x64 --publish never && node scripts/sync-desktop-dist.mjs'
    );
    expect(sourcePackage.build.appId).toBe('local.file-organizer');
    expect(sourcePackage.build.productName).toBe('文件整理');
    expect(sourcePackage.build.asar).toBe(false);
    expect(sourcePackage.build.directories.output).toBe('dist');

    const portablePackagePath = resolve(projectRoot, 'dist/resources/app/package.json');
    if (!existsSync(portablePackagePath)) {
      return;
    }

    const portablePackage = readJson(portablePackagePath);
    const portableMainPath = resolve(projectRoot, 'dist/resources/app', portablePackage.main);

    expect(portablePackage.main).toBe(sourcePackage.main);
    expect(portablePackage.version).toBe(sourcePackage.version);
    expect(portablePackage.releaseVersion).toBe(sourcePackage.releaseVersion);
    expect(existsSync(portableMainPath)).toBe(true);
    const distExePath = resolve(projectRoot, `dist/文件整理-v${sourcePackage.releaseVersion}.exe`);
    const releaseArchivePath = resolve(projectRoot, `dist/FileOrganizer-V${sourcePackage.releaseVersion}-win-x64.zip`);
    expect(existsSync(distExePath)).toBe(true);
    expect(existsSync(releaseArchivePath)).toBe(true);
    expect(existsSync(resolve(projectRoot, 'dist/文件整理.exe'))).toBe(false);
    expect(existsSync(resolve(projectRoot, 'dist/ChronoFile.exe'))).toBe(false);
    expect(existsSync(resolve(projectRoot, 'dist/相册管理.exe'))).toBe(false);
    expect(existsSync(resolve(projectRoot, 'dist/desktop'))).toBe(false);
    expect(existsSync(resolve(projectRoot, 'dist/renderer'))).toBe(false);
    expect(existsSync(resolve(projectRoot, '相册管理软件'))).toBe(false);
  });

  it('uses the bundled blue icon assets for the app icon', () => {
    const sourceIconPath = resolve(projectRoot, 'assets/app-icon.png');
    const sourceIcoPath = resolve(projectRoot, 'assets/app-icon.ico');
    const packagedIconPath = resolve(projectRoot, 'dist/resources/app/assets/app-icon.png');
    const packagedIcoPath = resolve(projectRoot, 'dist/resources/app/assets/app-icon.ico');
    const sourcePackage = readJson(resolve(projectRoot, 'package.json'));

    expect(existsSync(sourceIconPath)).toBe(true);
    expect(existsSync(sourceIcoPath)).toBe(true);
    expect(existsSync(resolve(projectRoot, 'assets/app-icon.svg'))).toBe(false);
    expect(sourcePackage.build.win.icon).toBe('assets/app-icon.ico');

    if (existsSync(packagedIconPath)) {
      expect(fileHash(packagedIconPath)).toBe(fileHash(sourceIconPath));
      expect(existsSync(packagedIcoPath)).toBe(true);
    }
  });

  it.skipIf(!existsSync(resolve(packagedAppDirectory, 'package.json')))(
    'loads runtime dependencies from inside the packaged app',
    () => {
      const packagedRequire = createRequire(resolve(packagedAppDirectory, 'package.json'));
      const realAppDirectory = realpathSync(packagedAppDirectory);

      for (const dependency of ['exifr', 'xlsx']) {
        const dependencyPath = realpathSync(packagedRequire.resolve(dependency));
        const relativePath = relative(realAppDirectory, dependencyPath);
        expect(isAbsolute(relativePath)).toBe(false);
        expect(relativePath.startsWith('..')).toBe(false);
      }

      expect(typeof packagedRequire('exifr').parse).toBe('function');
      expect(typeof packagedRequire('xlsx').readFile).toBe('function');
      expect(typeof packagedRequire('xlsx').writeFile).toBe('function');
    }
  );

  it('keeps only one desktop app instance and focuses the open window', () => {
    const mainSource = readFileSync(resolve(projectRoot, 'electron/main.js'), 'utf8');

    expect(mainSource).toContain('app.requestSingleInstanceLock()');
    expect(mainSource).toContain("app.on('second-instance'");
    expect(mainSource).toContain('mainWindow.isMinimized()');
    expect(mainSource).toContain('mainWindow.restore()');
    expect(mainSource).toContain('mainWindow.focus()');
  });
});
