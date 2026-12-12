# Changelog

[中文](CHANGELOG.md) | **English**

This file documents notable changes to File Organizer.

## [26.12.13.1] - 2026-12-13

- Undo a time edit with **Undo**, **Ctrl+Z**, or **Operation History** after restarting. Each file gets its own original creation, modification, and access times back.
- Undoing a move or a rename-and-move now removes empty folders created by that batch, starting with the deepest folder. Pre-existing folders, folders with contents, and folders from older releases are kept.
- Fixed a Windows issue that could leave creation times unchanged. Time undo now checks the entire batch for replacements or subsequent edits before restoring timestamps.

## [26.12.13] - 2026-12-13

- Use **Undo** in the top toolbar or press **Ctrl+Z** outside text fields to reverse the most recent eligible rename, move, rename-and-move, or Excel rename batch. Review the current and original paths before confirming. The file list refreshes when undo succeeds.
- The latest 60 history entries remain available after restarting File Organizer. You can undo a batch from **Operation History**. Batches that touch the same path are undone newest first.
- Undo checks for missing files and occupied original paths before making changes. If a check fails, the whole batch stops and existing files are preserved. You can resolve the problem and retry.

## [26.12.12] - 2026-12-12

### Fixed

- Fixed a Windows startup crash caused by a missing `exifr` package. The release now includes `exifr` for photo timestamps, `xlsx` for Excel workbooks, and their runtime dependencies. [Issue #1](https://github.com/zhongmorn/FileOrganizer/issues/1)

### Changed

- Local desktop builds and automated releases now use the same build steps. The build checks that both libraries load from the packaged app before creating the ZIP.
- Verified `FileOrganizer-V26.12.12-win-x64.zip` after extracting it outside the project folder. `文件整理-v26.12.12.exe` opened the main window, and the photo library and Excel import and export worked from the extracted copy.

## [26.07.02] - 2026-07-02

### Added

- Unified the app name as `文件整理`, with `File Organizer` used in English documentation.
- Added timeline browsing for photos, videos, and ordinary files.
- Added custom batch rename templates, including `{yy}`, `{MM}`, `{dd}`, `{index}`, and `{name}`.
- Added folder templates for move and rename-and-move operations.
- Added Excel export, import, and spreadsheet-based rename workflows.
- Added extension editing through Excel import. Empty new extension values keep the original extension.
- Added batch editing for file creation, modified, and access times with configurable intervals.
- Added duplicate file detection by size and SHA-256 hash.
- Added operation history and undo support for completed rename and move operations.
- Added conflict detection before file operations.
- Added a product QA report for the first public release candidate.

### Changed

- Changed the visual theme to a blue color system.
- Moved search, file type, recursive mode, page navigation, and Excel actions into the top toolbar.
- Moved operation controls and destination folder selection into the right-side preview panel.
- Changed Windows release downloads to `FileOrganizer-V26.07.02-win-x64.zip`, which contains the full runnable app folder after extraction.
- Updated project metadata to `file-organizer`, `local.file-organizer`, and `文件整理`.

### Fixed

- Fixed a packaged app startup error caused by an incorrect main process path.
- Fixed layout issues in the toolbar and empty state.
- Removed old green theme remnants after the blue theme update.

### Known Notes

- If the Windows executable is running, `pnpm run build:desktop` may fail because Windows locks `dist\文件整理-v26.07.02.exe`. Close the app before rebuilding.
- `package.json` uses `26.7.2` because npm package versions must follow semantic version rules. The public release version remains `26.07.02`.
