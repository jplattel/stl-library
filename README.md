# STL Library

A local desktop app for browsing, tagging, and organizing STL files — built with Tauri + Vite + Three.js.

## Features

- Pick a folder of STL files and browse with 3D thumbnails
- Tag models, assign categories, and filter by folder/path
- **Print lists**: `todo` (print queue) and `spare` (reprint when idle)
- **Start next print**: header button opens the newest To-print model in Bambu Studio and selects it in the app
- **Duplicates**: sidebar filter for exact content matches (SHA-256) and same-name copies in different folders
- **Folder watch**: recursively import new `.stl` / `.3mf` (convert 3MF → STL), preserve parent folders when nested, then remove them from the watch folder; click the notification/toast to focus and select imports
- **Sort**: newest / oldest / name / size (default: newest first)
- **Open in slicer**: right-click one or more models → **Open in Bambu Studio** or **Open in PrusaSlicer** (one launch with all selected files)
- **OS drag-out**: drag model cards out of the window onto Bambu, Finder, or other apps; in-app drag to lists/tags/folders still works inside the window
- **Open With / STL handler**: OS can open `.stl` files with STL Library; files are **copied** into the library root (auto-renamed on clash). If no library folder is set, the app prompts first. Requires a **packaged** build for file-association registration; single-instance forwards opens into the running app
- Create folder with items: right-click selection → create a sibling folder and move the files into it
- All metadata and thumbnails stored locally (IndexedDB)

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

### File association

`.stl` Open With registration comes from `bundle.fileAssociations` and applies after you **rebuild and install** a packaged app. During `tauri dev`, associations are not registered by the OS; you can still exercise imports by invoking `import_opened_stls` with absolute paths. On macOS, use **Open With → Other / Always** once if the system does not yet list STL Library as a default handler.

## Project layout

| Path | Purpose |
|------|---------|
| `index.html` | App shell (HTML + CSS) |
| `src/main.js` | Frontend logic |
| `src-tauri/` | Rust backend (folder scan, file read, native dialogs) |

## Browser mode

The app still works as a standalone HTML file in Chrome/Edge (File System Access API). In the Tauri app, folder picking uses native dialogs and Rust file I/O instead.
