# STL Open With / file handler — Design

Date: 2026-08-24

**Status:** Implemented on `feature/stl-open-with-file-handler` (see implementation plan). Packaged OS Open With still needs a local GUI install to confirm association UI.

## Problem

Users cannot open an `.stl` from Finder/Explorer or other apps into STL Library. There is no OS file association, and no path to copy an externally opened file into the chosen library folder.

## Goals

- Register STL Library as an OS **Open With** handler for `.stl`
- On open: **copy** the file into the **library root** (leave the original alone)
- If no library folder is set: **prompt to choose one**, then copy
- Name clashes: **auto-rename** (`model.stl` → `model (1).stl`, …)
- If the app is already running: forward the path into that instance (single-instance)
- After import: same feedback as folder-watch imports (toast + focus/select the new file)

## Non-goals (v1)

- Drag-drop onto the window
- In-app **Import STL…** menu action
- `.3mf` Open With / conversion on open
- Moving or deleting the source file
- Changing watch-folder behavior

## Approach

**File association + Opened / launch paths + single-instance (Approach A).**

Register `.stl` via Tauri `bundle.fileAssociations`. Handle OS opens on cold start and via `tauri-plugin-single-instance` when already running. Reuse the watch-style copy + `unique_dest` helpers into the library root, emit existing `stl-imported` / `stl-import-failed` events, and reuse the frontend toast/focus flow.

## Flow

1. User Open Withs an `.stl` (or sets STL Library as the handler and double-clicks).
2. OS launches the app or forwards the path to the running instance.
3. App resolves library root — if missing, show Choose folder, save it, then continue.
4. Backend copies into library root with collision-safe rename; does **not** remove the source.
5. Frontend rescans (or applies the import event), shows toast, focuses the new model.

## Architecture

### Components

1. **Bundle registration** — `tauri.conf.json` `bundle.fileAssociations` for `.stl` (STL model) so the OS lists STL Library under Open With / default apps.
2. **Single-instance** — add `tauri-plugin-single-instance`. Cold start keeps argv/opened paths; a second Open With forwards those paths into the running app and focuses the window.
3. **Open ingress (Rust)** — on launch and on single-instance callback, collect absolute `.stl` paths. Queue them if the frontend isn’t ready yet.
4. **Import command** — new `import_opened_stls(paths, library)` that reuses watch’s **copy + `unique_dest`** helpers into the **library root** only. **Does not** delete the source. Emits the existing `stl-imported` / `stl-import-failed` events.
5. **Frontend** — listen for a small `stl-open-request` (or flush pending on ready). If `rootPath` is missing, run the usual Choose folder flow, persist it, then invoke the import command. Reuse the current toast + focus/select path.

### Data flow

```
OS → (launch | single-instance) → pending paths
  → (optional folder prompt) → copy into library root
  → stl-imported → rescan / toast / focus
```

### Boundaries

- Source file untouched; library gets a copy.
- `.stl` only in v1; non-STL opens ignored with a clear failure event.
- Associations apply to **bundled** installs; during `tauri dev`, exercise the import command with test paths.

## Error handling & edge cases

### Library missing

If Open With arrives with no `rootPath`: show Choose folder (existing dialog). On cancel, drop the pending open and show a short message (“Choose a library folder to import opened STLs”). On success, persist and proceed.

### Bad / unreadable sources

- Missing path, permission denied, or non-file → emit `stl-import-failed` with the filename + reason; don’t block other paths in a multi-file open.
- Non-`.stl` → ignore / fail that path only.

### Name clashes & copies

- Auto-rename via existing `unique_dest` (`model (1).stl`, …).
- Source stays in place even if copy fails mid-way (no partial delete of original).

### App already running

- Single-instance forwards paths; focus/raise the main window so the toast is visible.
- If a folder prompt is already open, queue opens until that resolves (or append after).

### Multi-file Open With

Support N paths in one event: copy each independently; one toast summarizing count (same pattern as watch imports).

### Platform notes

- Associations take effect after install/rebuild of the bundled app.
- macOS may need a one-time “Open With → Other / Always” until the user sets a default; document that, don’t force defaults.

## Testing & success criteria

### Success criteria

- Bundled app appears as an Open With target for `.stl`.
- Opening an STL copies it into the library root; original unchanged.
- No library set → folder prompt → copy after selection.
- Duplicate names → `name (N).stl`.
- App already open → path forwarded; window focused; toast + select.
- Multi-select Open With imports all valid STLs.
- Failures surface via existing import-failed UX without crashing.

### Test plan

1. **Unit (Rust):** open-import helper — clash rename, reject non-stl, leave source intact.
2. **Command:** invoke `import_opened_stls` with temp files into a temp library; assert copies + events.
3. **Manual cold start:** Open With while app quit → launches, imports, focuses card.
4. **Manual warm start:** Open With while running → no second window; import in existing session.
5. **No library:** clear `rootPath`, Open With → prompt → import.
6. **Clash:** pre-seed `foo.stl`, open another `foo.stl` → `foo (1).stl`.
7. **Cancel prompt:** Open With with no library → cancel → no copy, clear message.

### Out of scope to verify in v1

- Window drag-drop, in-app Import menu, `.3mf` open-with.

## Implementation notes

- Prefer extracting shared copy/rename helpers from `src-tauri/src/watch.rs` if needed so open-import and watch stay consistent.
- Persist library path via existing `rootPath` IndexedDB/`meta` flow; no new settings surface.
- README: document Open With / file association and that a packaged build is required for OS registration.
