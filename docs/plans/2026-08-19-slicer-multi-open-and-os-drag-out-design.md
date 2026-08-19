# Multi-open slicers & OS drag-out — Design

Date: 2026-08-19

## Problem

Users can open a single model in Bambu Studio from the context menu, but cannot:

1. Open **multiple** selected models in one slicer launch
2. Drag selected STLs **out of the app** onto Bambu Studio (or other apps)
3. Open models in **PrusaSlicer** as a first-class peer action

In-app drag already supports lists/tags/folders; it does not export files to the OS.

## Goals

- True **OS drag-out** of selected model file paths (drop onto Bambu, Finder, Explorer, etc.)
- Keep **in-app** pointer drag for sidebar lists, tags, and folder moves
- Context menu: **Open in Bambu Studio** and **Open in PrusaSlicer** as separate items
- Both menu actions support **1+** selected models
- **One slicer process** launched with all selected absolute paths
- Desktop / Tauri only

## Non-goals

- Changing “Start next print” beyond today’s single-file Bambu behavior
- Browser-mode OS drag-out or slicer launches
- OS drag-out from folder cards (model cards only for v1)
- Settings UI for preferred/default slicer
- Replacing in-app drag with HTML5-only drag

## Approach

**Native Tauri file drag** when the pointer leaves the window, plus **multi-path open commands** for Bambu Studio and PrusaSlicer. In-app pointer drag remains for drops that stay inside the app.

## Flow — Multi-open

1. User selects one or more model cards.
2. Right-click → **Open in Bambu Studio** or **Open in PrusaSlicer**.
3. Frontend invokes a command with `root` + `relative_paths: Vec<String>`.
4. Backend resolves each path under the library root, builds absolute paths, launches one slicer process with all paths as arguments.
5. On failure (not installed, no valid paths), show a short alert (same style as today’s Bambu message, with slicer-specific text).

## Flow — OS drag-out + in-app coexistence

1. Pointer down on a model card → pending drag with `getDragIds` (multi-select aware), same as today.
2. Move **inside** the window → ghost + in-app drop targets (lists/tags/folders) unchanged.
3. Pointer **leaves the app window** (or crosses an edge threshold) before an in-app drop → cancel in-app drop UI and start a **native file drag** with absolute paths for the dragged ids.
4. Drop on an external app → OS handles it; library files are not moved/copied by us.
5. Drop back inside without leaving → `applyDrop` as today.
6. Leave window then cancel / no drop → end drag cleanly; no accidental in-app apply.

Folder-card drags remain in-app only (v1).

## Backend

### Open commands

Extend or replace single-path Bambu open with multi-path variants:

```text
open_in_bambu_studio(root: String, relative_paths: Vec<String>) -> Result<(), String>
open_in_prusaslicer(root: String, relative_paths: Vec<String>) -> Result<(), String>
```

- Validate every path under `root` (reuse `canonical_stl_path` / equivalent)
- If none valid → error
- Prefer **path args** over URL schemes for multi-file (schemes are typically one-file)
- Launch **one process** with all absolute paths

**Prusa discovery** (mirror Bambu style):

- macOS: bundle / app name (`com.prusa3d.slicer` / `PrusaSlicer`)
- Windows / Linux: common install paths, `PATH`, flatpak where applicable

### Native file drag

- Resolve selected relative paths → absolute paths under library root
- Start platform native drag with those file paths (Tauri drag plugin or equivalent)
- Only when Tauri + library root + at least one valid file path
- If drag API unavailable → keep in-app drag; do not crash

## Frontend

### Context menu (`showModelContextMenu`)

| Item | Enabled when |
|------|----------------|
| Open in Bambu Studio | Tauri + root + count ≥ 1 |
| Open in PrusaSlicer | Tauri + root + count ≥ 1 |

Remove the old `count !== 1` restriction on Bambu. Keep **Open** (modal preview) single-file as today.

### Helpers

- `openInBambuStudio(ids)` / `openInPrusaSlicer(ids)` → invoke multi-path commands
- Drag controller: detect window leave / edge → hand off to native file drag; otherwise keep `finishPointerDrag` / `applyDrop`

## Error handling

- Slicer not installed → alert with slicer-specific message
- Missing/invalid paths → omit from launch/drag; if none left, error / no-op
- Partial open failure → surface message; do not claim success
- OS drag unavailable → in-app drag still works
- Browser / no root → menu disabled; no OS drag-out

## Verification (manual, Tauri)

1. Multi-select → Open in Bambu / Prusa → all files in one slicer session
2. Single-file open still works for both slicers
3. Drag selected models onto Bambu / Finder / desktop outside the app
4. Drag to sidebar list/tag still applies in-app actions
5. Leave window then cancel → no metadata or filesystem side effects
6. Browser mode → slicer items disabled; no OS drag

## Files likely touched

- `src-tauri/src/lib.rs` — multi-path open commands, Prusa launcher, drag helpers
- `src-tauri/Cargo.toml` / capabilities — drag plugin + permissions if needed
- `src/main.js` — context menu, open helpers, drag controller handoff

## Out of scope for v1

- Preferred-slicer setting
- Folder-card OS drag-out
- Undo for external drops (OS owns the drop)
- Changing Start next print
