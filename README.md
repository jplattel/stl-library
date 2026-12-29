![STL Library - logo](https://files.jplattel.nl/2026/08/vh8Wkg.png)

# STL Library

A local desktop app for browsing, tagging, and organizing STL files — built with Tauri + Vite + Three.js.

## Features

- Pick a folder of STL files and browse with 3D thumbnails
- Tag models, assign categories, and filter by folder/path
- **Print lists**: `todo` (print queue) and `spare` (reprint when idle)
- **Start next print**: split header button opens the newest To-print model in Bambu Studio or PrusaSlicer (chevron switches preferred slicer without launching; badge shows B/P)
- **Duplicates**: sidebar filter for exact content matches (SHA-256) and same-name copies in different folders
- **Folder watch**: recursively import `.stl` / `.3mf` (copy, keep parent folders when nested), then remove them from the watch folder; imports existing files when monitoring starts; click the notification/toast to focus and select imports
- **Sort**: newest / oldest / name / size (default: newest first)
- **Open in slicer**: right-click one or more models → **Open in Bambu Studio** or **Open in PrusaSlicer** (one launch with all selected files)
- **OS drag-out**: drag model cards out of the window onto Bambu, Finder, or other apps; in-app drag to lists/tags/folders still works inside the window
- **Open With / Fusion**: OS and Fusion’s 3D Print utility can open `.stl` / `.3mf` files with STL Library; the opened file is moved into the library root. Dropping files onto the window copies them (source stays)
- Create folder with items: right-click selection → create a sibling folder and move the files into it
- **Trash + Undo**: deleting moves models to a hidden `.trash` folder inside the library instead of unlinking them; undo from the toast or <kbd>⌘Z</kbd> right after, and empty the trash from Settings when you're sure
- All metadata and thumbnails stored locally (IndexedDB)



## Open With / Fusion

Use STL Library from Finder, Explorer, or other apps via **Open With**. Fusion’s **3D Print → Print Utility** can send a mesh to the same place: pick **Custom** and choose `STL Library.app`. The app has to be a packaged build so macOS can open `.stl` / `.3mf` files with it.


| Behavior         | Detail                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| Opened files     | Fusion, Open With, and double-click **move** the file into the **library root**                |
| Window drop      | Drop `.stl` / `.3mf` onto the window to **copy** into the library root (the original stays)    |
| Name clash       | Existing `model.stl` is kept; the new file becomes `model (1).stl`, etc.                       |
| Already inside   | A file that already lives in the library is left where it is                                   |
| No library yet   | App prompts **Choose STL folder**, then imports                                                |
| Already running  | The open is delivered to the running window (macOS document open, or single-instance on argv) |
| Feedback         | Same toast + focus/select as folder-watch imports                                              |
| Formats          | `.stl` and `.3mf`                                                                               |


**Fusion (macOS)**

1. `npm run tauri build`, then install or locate `src-tauri/target/release/bundle/macos/STL Library.app`.
2. In Fusion: **Utilities → Make → 3D Print**.
3. Preparation type: **Print Utility**. Select the body.
4. Application: **Custom**, then choose `STL Library.app`.
5. Format: **STL** or **3MF**, then OK.

Fusion writes a temp mesh and opens it with STL Library. The file is moved into the library root. Use the packaged `STL Library.app` — Fusion cannot target the `tauri dev` process.

**Packaged build required** for OS file-association registration (`bundle.fileAssociations`). After installing the app:

- **macOS**: right-click an `.stl` or `.3mf` → Open With → STL Library (use **Always** if you want it as the default)
- **Windows / Linux**: Open With / default apps for `.stl` / `.3mf` after install. Fusion’s custom print utility should point at the installed executable; it passes the mesh path on the command line.

During `tauri dev`, the OS usually does **not** register associations. You can still smoke-test the import path from the webview console, or drop files onto the window:

```js
await window.__TAURI__.core.invoke('import_opened_stls', {
  paths: ['/absolute/path/to/test.stl'],
  library: '/absolute/path/to/your/library',
  moveSource: true,
});
```

Design: `docs/plans/2026-08-24-stl-open-with-file-handler-design.md`

## Development

Requires [Node.js](https://nodejs.org/) and [Rust](https://rustup.rs/).

```bash
npm install
npm run tauri dev
```

Always run `npm install` on the machine you develop on. **Do not sync** `node_modules` or `src-tauri/target` **via Dropbox** between Linux and macOS — the Tauri CLI ships platform-native binaries and Rust build output is machine-specific.

### “failed to read plugin permissions” / missing `app_hide.toml`

Stale or partially synced `src-tauri/target` (often from Dropbox). Fix **on the Mac**:

```bash
npm run tauri:clean
npm run tauri dev
```

To stop it recurring, exclude `src-tauri/target` from Dropbox sync (same as `node_modules`):

```bash
xattr -w com.dropbox.ignored 1 src-tauri/target 2>/dev/null || true
```

### “Cannot find native binding” / missing `@tauri-apps/cli-darwin-arm64`

Your Mac is using a Linux-built `node_modules` (often Dropbox-synced). Fix **on the Mac**:

```bash
cd stl-library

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

