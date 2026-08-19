# Create folder with items — Design

Date: 2026-08-19

## Problem

Users can multi-select models and move them via **Move to → New folder…**, but that path expects a relative destination path and is easy to miss. They want a clear right-click action: **Create folder with items** — create a folder and move the selection into it.

## Goals

- Right-click selected model(s) → **Create folder with items**
- Create the new folder as a **sibling of the selection** (same parent folder)
- Prompt for **folder name only** (not a full path)
- Work for **one or more** models
- Only when all selected models share the **same parent folder**
- Dedicated Tauri command for create + move (not only frontend wrapping of `move_stl_file`)

## Non-goals

- Changing **Move to → New folder…** behavior (keep for arbitrary destinations)
- Moving folder cards as a group via this action
- Automatic naming / suggested names
- Rolling back partial moves
- Browser-mode filesystem writes

## Approach

**New Rust command** `create_folder_with_items`, plus a top-level context menu item that calls it and migrates frontend metadata like existing move.

## Flow

1. User selects one or more model cards (shift/ctrl/marquee as today).
2. Right-click a selected card (or click an unselected card → selection becomes that card, as today).
3. If all selected relative paths share the same parent, show **Create folder with items** enabled.
4. User chooses the action → prompt: `Folder name:`.
5. On confirm, frontend invokes:

   `create_folder_with_items(root, relative_paths, folder_name)`

6. Backend validates, creates `parent/folder_name`, moves each file, returns new relative paths (or per-file errors).
7. Frontend migrates metadata/thumbnails/hashes via existing `migrateFileRecord`, updates `files` / selection / cards, saves meta, refreshes filters + grid.

## Backend

### Command

```text
create_folder_with_items(
  root: String,
  relative_paths: Vec<String>,
  folder_name: String,
) -> Result<Vec<String>, String>
```

Or return a structured result with successes + errors if partial failure is easier to surface; otherwise mirror current move loop semantics from the frontend by returning successfully moved paths and letting the frontend call per-file if preferred.

**Preferred:** command moves all files in one call, returns `Vec<String>` of new relative paths in the same order as inputs when fully successful; on partial failure, either:

- fail the whole command only for validation errors (invalid name, mixed parents, path escape), and for per-file IO errors collect what succeeded — **document choice in implementation:** match existing `moveFiles` UX by allowing partial success and reporting failed files.

Implementation detail for partial success: return a JSON-friendly structure:

```text
{ moved: [{ from, to }], errors: [{ path, message }] }
```

### Validation

- Library `root` must exist
- `folder_name` non-empty after trim; reject if contains `/`, `\`, or `..`, or is `.` / `..`
- Every `relative_path` must resolve under `root` (no path escape)
- All paths must share the same parent directory (relative)
- Create destination with `create_dir_all`
- If destination folder already exists, **reuse it** (merge)
- Move with `rename`; on name collision inside destination, record error for that file and continue others

### Placement

- Parent of `a/b/model.stl` → `a/b`
- Parent of root-level `model.stl` → `""` → create `<name>/` at library root
- Destination relative folder = `parent/folder_name` (or just `folder_name` when parent is empty)

## Frontend

### Context menu (`showModelContextMenu`)

Add top-level item **Create folder with items** in the file-ops group (near **Move to**).

| Condition | Behavior |
|-----------|----------|
| Tauri + root + shared parent | Enabled |
| Mixed parents | Disabled |
| Browser / no root | Disabled; alert if invoked |

Label stays **Create folder with items** for single and multi selection.

### Prompt

- `prompt('Folder name:')`
- Cancel → no-op
- Trim; empty → alert / no-op

### After move

Reuse the same bookkeeping as `moveFiles`:

- `migrateFileRecord(oldId, newPath)`
- Update `files[]` id/path/name
- Update `selectedIds` and `cardElements`
- `saveMeta()`, `renderPathFilters()`, `renderGrid()`
- Alert listing any per-file errors

### Keep existing

**Move to → New folder…** unchanged (prompt for relative path, call `moveFiles`).

## Error handling

- Mixed parents: disabled in UI; backend also rejects if called
- Invalid name: backend error → short alert
- Partial IO failures: keep successful moves; list failures
- Destination file collision: fail that file; continue others
- No empty-folder cleanup after source dirs empty (same as current move)

## Verification (manual, Tauri)

1. Multi-select same folder → create named folder → models under new folder card
2. Single model → same
3. Mixed-folder selection → menu item disabled
4. Cancel prompt → no disk/UI change
5. Existing folder name → files merge into that folder
6. Browser mode → disabled / alert

## Files likely touched

- `src-tauri/src/lib.rs` — new command + register in invoke handler
- `src/main.js` — menu item, invoke, metadata migration
- (optional) permissions / allowlist if Tauri command allowlist is explicit

## Out of scope for v1

- Inline rename UI (keep `prompt`)
- Undo
- Creating empty folders without items
- Applying the action to folder cards
