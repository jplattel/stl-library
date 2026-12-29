# Native 3MF beside STL — Design

Date: 2026-09-09

**Status:** Implemented

## Problem

Folder watch (and the 3MF toast copy) **converts** `.3mf` into one or more binary `.stl` files, then **deletes** the source archive. That throws away plates, colors, multiple objects, and slicer project data. Bambu Studio and PrusaSlicer already open `.3mf` natively — the library should too.

## Goals

- Treat `.3mf` as a **first-class library file** next to `.stl` (same browse, tag, select, move, delete, drag-out, open-in-slicer)
- **Copy** watched `.3mf` files into the library (keep parent folders), same as STL — **do not convert or explode**
- Show a 3D thumbnail / modal preview for 3MF
- Leave already-converted STLs on disk alone (no migration)

## Non-goals (v1)

- One card per mesh inside a 3MF (`model.3mf#2` virtual IDs)
- Editing or splitting 3MF contents
- OS **Open With** for `.3mf` (follow-up; today’s handler is `.stl` only)
- Recoloring / texture / paint preview (geometry only)
- Changing how existing `*.stl` files work

## Decision: one file = one card

A library item is a file on disk.

| | Convert to STL (today) | One card per `.3mf` (this plan) | One card per mesh |
|---|---|---|---|
| Keeps 3MF project data | No | Yes | Partial |
| Open in slicer | Opens generated STLs | Opens the real `.3mf` | Awkward (whole file or extract) |
| IDs / tags / move | Extra generated files | Path is the id | Virtual ids, fragile |
| Multi-object models | Split into `name_1.stl`… | One card, combined preview | Matches old split UX |

**Choose one card per `.3mf`.** Multi-object files show as one model; meta can say `3MF · N parts` when we already resolved meshes.

## Approach

Keep `.3mf` on disk. Reuse the existing STL preview pipeline by **extracting geometry in Rust** (already have `lib3mf-core` + transforms in `convert_3mf.rs`) and handing the frontend **binary STL bytes** only for thumbnails and the modal. The file in the library stays `.3mf`.

```
Watch / rescan
  .stl  → copy / list as today
  .3mf  → copy / list as a file (no conversion)

Preview / modal
  .stl  → read file bytes → STLLoader
  .3mf  → Rust resolve meshes → combined binary STL buffer → same STLLoader

Open in slicer / OS drag-out
  pass the real library path (.stl or .3mf)
```

Rejected for v1: Three.js `3MFLoader` in the worker (ZIP + extra deps, second parser, worse error parity with watch).

## Flow

### Watch import

1. `.stl` — unchanged: copy into library (preserve parent folder), remove from watch folder.
2. `.3mf` — **same copy path** as STL (`unique_dest`, parent folder, retries). **Do not** call `convert_3mf_to_library`.
3. Toast: “Imported `thing.3mf`” (not “3MF converted”).
4. Source `.3mf` is still removed from the watch folder after a successful copy (same as STL).

### Library scan

`scan_stl_folder` (name can stay) includes `.stl` and `.3mf`. Browser `scanDirectory` does the same.

### Preview

New command, e.g. `read_preview_mesh(root, relativePath) -> Vec<u8>`:

- `.stl` — read the file (same as `read_stl_file`)
- `.3mf` — `load_resolved_meshes` (keep retry), merge parts with existing transforms, write **in-memory** binary STL bytes
- Empty / unreadable 3MF → error; UI shows the existing ⚠ placeholder

Thumbnail worker stays on `STLLoader`. Cache key stays `theme:id` (id = relative path, so `foo.3mf` is distinct from `foo.stl`).

### Slicer / drag-out / move / delete

Path-based commands already work if we stop assuming `.stl` only. Confirm `resolve_library_file_paths` and Open With filters; watch/import helpers should accept both extensions.

## UI

- Card / list meta: show type, e.g. `folder · 1.2 MB` stays; add `3MF` (and `N parts` when known) so files are distinguishable
- Search already matches name/path, so `.3mf` is findable
- Import toast: drop “converted” wording

## Existing libraries

Files already exploded to `model_1.stl` stay. New watch imports keep `model.3mf`. No automatic cleanup.

## Testing

- Watch: `.3mf` is **copied** into the library (not turned into `.stl`); source removed; name clash → `model (1).3mf`
- Scan lists both extensions
- Preview extract: multi-mesh 3MF returns non-empty STL bytes; invalid archive errors
- Move/delete a `.3mf` like an STL
- Regression: STL watch + convert-path removal does not break STL import

## Implementation tasks

1. **Shared “library model file” helpers** — `is_stl` / `is_3mf` / `is_model_file` in one place; use in scan, watch, open-import, path resolve.
2. **Scan** — include `.3mf` in `scan_dir` and browser `scanDirectory`.
3. **Watch** — import `.3mf` via the STL copy helper (generalize `import_stl_file` → `import_model_file`); delete `convert_3mf_to_library` from the watch path.
4. **Preview extract** — refactor `convert_3mf.rs` into load + in-memory STL bytes; add `read_preview_mesh`; point `loadSTLArrayBuffer` / thumb pool at it.
5. **Frontend** — toast copy; optional `3MF` / parts meta; worker unchanged.
6. **Slicer / drag / move** — allow `.3mf` through any extension checks; smoke-test Bambu + Prusa with a real `.3mf`.
7. **Tests + README** — watch/scan/preview tests; README folder-watch line no longer says “convert 3MF → STL”.

## Follow-ups (not v1)

- Open With / file association for `.3mf` (copy into library root, no convert)
- Optional “show parts” drill-in for multi-object 3MF
- Color/paint preview
