# STL Library

A local desktop app for browsing, tagging, and organizing STL files — built with Tauri + Vite + Three.js.

## Features

- Pick a folder of STL files and browse with 3D thumbnails
- Tag models, assign categories, and filter by folder/path
- **Print lists**: `todo` (print queue) and `spare` (reprint when idle)
- **Start next print**: split header button opens the newest To-print model in Bambu Studio or PrusaSlicer (chevron switches preferred slicer without launching; badge shows B/P)
- **Duplicates**: sidebar filter for exact content matches (SHA-256) and same-name copies in different folders
- **Folder watch**: recursively import `.stl` / `.3mf` (convert 3MF → STL), preserve parent folders when nested, then remove them from the watch folder; imports existing files when monitoring starts; click the notification/toast to focus and select imports
- **Sort**: newest / oldest / name / size (default: newest first)
- **Open in slicer**: right-click one or more models → **Open in Bambu Studio** or **Open in PrusaSlicer** (one launch with all selected files)
- **OS drag-out**: drag model cards out of the window onto Bambu, Finder, or other apps; in-app drag to lists/tags/folders still works inside the window
- **Open With / STL handler**: OS can open `.stl` files with STL Library (see below)
- Create folder with items: right-click selection → create a sibling folder and move the files into it
- All metadata and thumbnails stored locally (IndexedDB)

## Open With / STL file handler

Use STL Library from Finder, Explorer, or other apps via **Open With** (or as the default `.stl` handler after a packaged install).

| Behavior | Detail |
|----------|--------|
| Copy, don’t move | The source file stays where it is; a copy lands in the **library root** |
| Name clash | Existing `model.stl` is kept; the new file becomes `model (1).stl`, etc. |
| No library yet | App prompts **Choose STL folder**, then imports |
| Already running | Single-instance forwards the path into the open window (no second app) |
| Feedback | Same toast + focus/select as folder-watch imports |
| Scope (v1) | `.stl` only — not `.3mf`, window drag-drop, or an in-app Import menu |

**Packaged build required** for OS file-association registration (`bundle.fileAssociations`). After `npm run tauri build` and installing the app:

- **macOS**: right-click an `.stl` → Open With → STL Library (use **Always** if you want it as the default)
- **Windows / Linux**: Open With / default apps for `.stl` after install

During `tauri dev`, the OS usually does **not** register associations. You can still smoke-test the import path from the webview console:

```js
await window.__TAURI__.core.invoke('import_opened_stls', {
  paths: ['/absolute/path/to/test.stl'],
  library: '/absolute/path/to/your/library',
});
```

Design: `docs/plans/2026-08-24-stl-open-with-file-handler-design.md`

## Development

Requires [Node.js](https://nodejs.org/) and [Rust](https://rustup.rs/).

```bash
npm install
npm run tauri dev
```

Always run `npm install` on the machine you develop on. **Do not sync `node_modules` via Dropbox** between Linux and macOS — the Tauri CLI ships platform-native binaries.

### “Cannot find native binding” / missing `@tauri-apps/cli-darwin-arm64`

Your Mac is using a Linux-built `node_modules` (often Dropbox-synced). Fix **on the Mac**:

```bash
cd ~/Dropbox/2Projects/stl-management

# 1) Stop Dropbox from re-syncing Linux binaries over the fix (recommended):
#    Dropbox menu → Preferences → Sync → Selective Sync
#    OR mark node_modules ignored:
xattr -w com.dropbox.ignored 1 node_modules 2>/dev/null || true

# 2) Reinstall for macOS (keep package-lock.json)
rm -rf node_modules
npm install
npm run tauri dev
```

If it still fails after install:

```bash
npm install @tauri-apps/cli-darwin-arm64 --save-optional
npm run tauri dev
```

## Build

```bash
npm run tauri build
```

Installers are written to `src-tauri/target/release/bundle/`:

- **Linux**: `.deb`, `.rpm`, or `.AppImage`
- **macOS**: `.dmg` / `.app` (when built on macOS)
- **Windows**: `.msi` / `.exe` (when built on Windows)

### macOS via GitHub Actions

Workflow: `.github/workflows/build-macos.yml`

- **Push / PR to `main`**: builds Apple Silicon (`aarch64-apple-darwin`) and uploads `.dmg` / `.app` as workflow artifacts.
- **Manual run**: Actions → **Build macOS** → **Run workflow** (optional `universal-apple-darwin` target).
- **Version tag** (`v0.1.0` or `app-v0.1.0`): builds a **universal** macOS binary and creates a **draft** GitHub Release.

```bash
git tag v0.1.0
git push origin v0.1.0
```

If tag releases fail with “Resource not accessible by integration”, enable **Workflow permissions → Read and write** in the repository settings. For signed/notarized builds, add Apple Developer secrets listed in the workflow file.

## Project layout

| Path | Purpose |
|------|---------|
| `index.html` | App shell (HTML + CSS) |
| `src/main.js` | Frontend logic (including Open With handling) |
| `src-tauri/` | Rust backend (folder scan, file read, native dialogs) |
| `src-tauri/src/open_import.rs` | Open With copy helpers + `import_opened_stls` |
| `src-tauri/tauri.conf.json` | Bundle config including `.stl` `fileAssociations` |

## Browser mode

The app still works as a standalone HTML file in Chrome/Edge (File System Access API). In the Tauri app, folder picking uses native dialogs and Rust file I/O instead.
