# Multi-open slicers & OS drag-out Implementation Plan

> **REQUIRED SUB-SKILL:** Use the executing-plans skill to implement this plan task-by-task.

**Goal:** Let users open one or more selected STLs in Bambu Studio or PrusaSlicer in a single launch, and drag model files out of the app onto other OS windows while keeping in-app list/tag/folder drops.

**Architecture:** Extend Rust launch helpers to accept multiple absolute paths and add a PrusaSlicer peer. Expose multi-path Tauri commands. Keep the existing pointer-drag controller for in-app drops; when the pointer leaves the window during an active model drag, cancel in-app UI and start a native file drag via `tauri-plugin-drag` with resolved absolute paths.

**Tech Stack:** Tauri 2, Rust (`src-tauri/src/lib.rs`), Vite frontend (`src/main.js`), `@crabnebula/tauri-plugin-drag` / `tauri-plugin-drag`, existing IndexedDB metadata (unchanged for opens/drags).

**Design doc:** `docs/plans/2026-08-19-slicer-multi-open-and-os-drag-out-design.md`

**Note:** This workspace may have no git remote/repo. Skip commit steps if `git status` fails; otherwise commit after each task.

---

### Task 1: Path resolution helper (TDD)

**TDD scenario:** New feature — full TDD cycle

**Files:**
- Modify: `src-tauri/src/lib.rs` (near `canonical_stl_path`)
- Test: `src-tauri/src/lib.rs` (`#[cfg(test)]` module)

**Step 1: Write the failing test**

Add tests that call a new helper `resolve_library_file_paths(root, relative_paths) -> Result<Vec<PathBuf>, String>`:

```rust
#[test]
fn resolve_library_file_paths_returns_absolute_files() {
    let root = temp_library("resolve");
    fs::write(root.join("a.stl"), b"a").unwrap();
    fs::create_dir_all(root.join("Parts")).unwrap();
    fs::write(root.join("Parts/b.stl"), b"b").unwrap();

    let paths = resolve_library_file_paths(
        &root.to_string_lossy(),
        &["a.stl".into(), "Parts/b.stl".into()],
    )
    .unwrap();

    assert_eq!(paths.len(), 2);
    assert!(paths[0].ends_with("a.stl"));
    assert!(paths[1].ends_with("b.stl"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn resolve_library_file_paths_rejects_empty() {
    let root = temp_library("empty");
    let err = resolve_library_file_paths(&root.to_string_lossy(), &[]).unwrap_err();
    assert!(err.to_lowercase().contains("no"));
    let _ = fs::remove_dir_all(&root);
}
```

Reuse `temp_library` from the existing `create_folder_with_items_tests` module, or extract a shared `test_support` submodule.

**Step 2: Run test to verify it fails**

Run: `cd /workspace/src-tauri && cargo test resolve_library_file_paths -- --nocapture`

Expected: FAIL — `resolve_library_file_paths` not found.

**Step 3: Write minimal implementation**

```rust
fn resolve_library_file_paths(
    root: &str,
    relative_paths: &[String],
) -> Result<Vec<PathBuf>, String> {
    if relative_paths.is_empty() {
        return Err("No files selected".into());
    }
    let mut out = Vec::with_capacity(relative_paths.len());
    for rel in relative_paths {
        out.push(canonical_stl_path(root, rel)?);
    }
    Ok(out)
}
```

**Step 4: Run test to verify it passes**

Run: `cd /workspace/src-tauri && cargo test resolve_library_file_paths -- --nocapture`

Expected: PASS

**Step 5: Commit (if git available)**

```bash
git add src-tauri/src/lib.rs
git commit -m "$(cat <<'EOF'
feat: add resolve_library_file_paths helper for multi-file opens

EOF
)"
```

---

### Task 2: Multi-path Bambu launcher (TDD)

**TDD scenario:** New feature — full TDD cycle

**Files:**
- Modify: `src-tauri/src/lib.rs` (`launch_bambu_studio`, `open_in_bambu_studio`)

**Step 1: Write the failing test**

Test a pure helper that builds the path-arg slice used by launchers (do **not** require Bambu installed):

```rust
#[test]
fn path_args_from_files_preserves_order() {
    let files = vec![
        PathBuf::from("/tmp/a.stl"),
        PathBuf::from("/tmp/b.stl"),
    ];
    let args = path_strings(&files);
    assert_eq!(args, vec!["/tmp/a.stl".to_string(), "/tmp/b.stl".to_string()]);
}
```

Also add a command-level test that `open_in_bambu_studio` with empty paths errors via the shared resolver (after signature change) — or test `open_in_bambu_studio` validation path without launching by using nonexistent root:

```rust
#[test]
fn open_in_bambu_studio_errors_when_root_missing() {
    let err = open_in_bambu_studio(
        "/no/such/library".into(),
        vec!["a.stl".into()],
    )
    .unwrap_err();
    assert!(!err.is_empty());
}
```

**Step 2: Run tests — expect FAIL** on missing `path_strings` / wrong command signature.

**Step 3: Implement**

1. Add helper:

```rust
fn path_strings(files: &[PathBuf]) -> Vec<String> {
    files
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
}
```

2. Change `launch_bambu_studio(file: &Path)` → `launch_bambu_studio(files: &[PathBuf])`:
   - If `files.is_empty()` → `Err("No files selected".into())`
   - Build `paths = path_strings(files)` and pass **all** path strings into each spawn/`open` attempt (e.g. macOS `open -b com.bambulab.bambu-studio -- path1 path2`)
   - **Do not** use URL-scheme fallbacks when `files.len() > 1` (schemes are single-file); keep URL fallback only for `files.len() == 1`
   - Flatpak: `flatpak run com.bambulab.BambuStudio path1 path2 ...`

3. Change command signature:

```rust
#[tauri::command]
fn open_in_bambu_studio(root: String, relative_paths: Vec<String>) -> Result<(), String> {
    let files = resolve_library_file_paths(&root, &relative_paths)?;
    launch_bambu_studio(&files)
}
```

Keep invoke-handler registration name `open_in_bambu_studio`.

**Step 4: Run**

`cd /workspace/src-tauri && cargo test open_in_bambu_studio_errors_when_root_missing path_args_from_files -- --nocapture`

Expected: PASS. Also `cargo check` should succeed.

**Step 5: Commit**

```bash
git add src-tauri/src/lib.rs
git commit -m "$(cat <<'EOF'
feat: open multiple files in one Bambu Studio launch

EOF
)"
```

---

### Task 3: PrusaSlicer launcher + command (TDD)

**TDD scenario:** New feature — full TDD cycle

**Files:**
- Modify: `src-tauri/src/lib.rs`

**Step 1: Failing tests**

```rust
#[test]
fn open_in_prusaslicer_errors_when_root_missing() {
    let err = open_in_prusaslicer(
        "/no/such/library".into(),
        vec!["a.stl".into()],
    )
    .unwrap_err();
    assert!(!err.is_empty());
}

#[test]
fn open_in_prusaslicer_rejects_empty_selection() {
    let root = temp_library("prusa-empty");
    let err = open_in_prusaslicer(root.to_string_lossy().into_owned(), vec![]).unwrap_err();
    assert!(err.to_lowercase().contains("no"));
    let _ = fs::remove_dir_all(&root);
}
```

**Step 2: Run — expect FAIL** (function missing).

**Step 3: Implement `launch_prusaslicer(files: &[PathBuf])`** mirroring Bambu structure:

- Error message: `"PrusaSlicer not found. Tried common app names and install paths. Install from prusa3d.com or open the .stl manually once."`
- macOS: try `open -b com.prusa3d.slicer -- paths…`, then `-a PrusaSlicer`, then direct `/Applications/PrusaSlicer.app/Contents/MacOS/PrusaSlicer`
- Windows: `ProgramFiles` / `LOCALAPPDATA` candidates like `Prusa3D/PrusaSlicer/prusa-slicer.exe`, `PrusaSlicer/prusa-slicer.exe`; PATH commands `prusa-slicer.exe`, `prusa-slicer`
- Linux: `prusa-slicer`, `PrusaSlicer`; flatpak `com.prusa3d.PrusaSlicer`; optional `/usr/bin/prusa-slicer`
- Always pass **all** path args to one process
- No URL-scheme required for v1 unless a well-known scheme exists and is needed for single-file fallback

```rust
#[tauri::command]
fn open_in_prusaslicer(root: String, relative_paths: Vec<String>) -> Result<(), String> {
    let files = resolve_library_file_paths(&root, &relative_paths)?;
    launch_prusaslicer(&files)
}
```

Register in `generate_handler![..., open_in_prusaslicer, ...]`.

**Step 4: Run tests + `cargo check`**

Expected: PASS / compile OK.

**Step 5: Commit**

```bash
git add src-tauri/src/lib.rs
git commit -m "$(cat <<'EOF'
feat: add open_in_prusaslicer multi-file command

EOF
)"
```

---

### Task 4: Frontend multi-open menu + helpers

**TDD scenario:** Trivial/UI wiring — judgment; backend already tested. Manually verify after Task 8.

**Files:**
- Modify: `src/main.js` (`openInBambuStudio`, context menu ~2525, modal wiring ~3513)
- Modify: `index.html` (optional modal Prusa button next to `#modalOpenBambu`)

**Step 1: Update open helpers**

Replace single-id Bambu helper with multi-id APIs:

```javascript
async function openInSlicer(command, ids, label) {
  if (!isTauri || !rootPath) return;
  const relativePaths = ids
    .map((id) => files.find((f) => f.id === id)?.path)
    .filter(Boolean);
  if (!relativePaths.length) return;
  try {
    await invoke(command, { root: rootPath, relativePaths });
  } catch (err) {
    console.error(err);
    alert(typeof err === 'string' ? err : `Could not open ${label}.`);
  }
}

async function openInBambuStudio(ids) {
  const list = Array.isArray(ids) ? ids : [ids];
  await openInSlicer('open_in_bambu_studio', list, 'Bambu Studio');
}

async function openInPrusaSlicer(ids) {
  const list = Array.isArray(ids) ? ids : [ids];
  await openInSlicer('open_in_prusaslicer', list, 'PrusaSlicer');
}
```

Update all call sites that passed a single id (`startNextPrint`, modal button, context menu) to pass an array or rely on the Array.isArray shim.

**Step 2: Context menu**

In `showModelContextMenu`:

```javascript
{
  label: 'Open in Bambu Studio',
  disabled: !isTauri || !rootPath || count < 1,
  action: () => openInBambuStudio(ids),
},
{
  label: 'Open in PrusaSlicer',
  disabled: !isTauri || !rootPath || count < 1,
  action: () => openInPrusaSlicer(ids),
},
```

**Step 3: Modal parity (small)**

In `index.html` add `#modalOpenPrusa` button beside Bambu. In `main.js`, unhide both in Tauri and wire click → `openInPrusaSlicer([openFileId])`.

**Step 4: Commit**

```bash
git add src/main.js index.html
git commit -m "$(cat <<'EOF'
feat: multi-select open in Bambu Studio and PrusaSlicer

EOF
)"
```

---

### Task 5: Absolute-path command for OS drag

**TDD scenario:** New feature — full TDD cycle

**Files:**
- Modify: `src-tauri/src/lib.rs`

**Step 1: Failing test**

```rust
#[test]
fn absolute_paths_for_drag_returns_strings() {
    let root = temp_library("drag-paths");
    fs::write(root.join("a.stl"), b"a").unwrap();
    let paths = absolute_paths_for_drag(
        root.to_string_lossy().into_owned(),
        vec!["a.stl".into()],
    )
    .unwrap();
    assert_eq!(paths.len(), 1);
    assert!(PathBuf::from(&paths[0]).is_file());
    let _ = fs::remove_dir_all(&root);
}
```

**Step 2: Run — FAIL**

**Step 3: Implement**

```rust
#[tauri::command]
fn absolute_paths_for_drag(
    root: String,
    relative_paths: Vec<String>,
) -> Result<Vec<String>, String> {
    Ok(path_strings(&resolve_library_file_paths(&root, &relative_paths)?))
}
```

Register in `generate_handler!`.

**Step 4: `cargo test absolute_paths_for_drag -- --nocapture`** → PASS

**Step 5: Commit**

```bash
git add src-tauri/src/lib.rs
git commit -m "$(cat <<'EOF'
feat: expose absolute_paths_for_drag for native OS drag-out

EOF
)"
```

---

### Task 6: Add `tauri-plugin-drag` dependency + permissions

**TDD scenario:** Trivial config — judgment

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/src/lib.rs` (`run()`)
- Modify: `src-tauri/capabilities/default.json`
- Modify: `package.json`

**Step 1: Add deps**

```bash
cd /workspace
# Prefer versions compatible with Tauri 2 — pin to tauri-plugin-drag 2.x
cd src-tauri && cargo add tauri-plugin-drag@2
cd /workspace && npm install @crabnebula/tauri-plugin-drag
```

If the npm package name/version differs for v2, check crates.io/`docs.rs` for `tauri-plugin-drag` 2.x guest bindings and use the matching package.

**Step 2: Register plugin**

In `run()`:

```rust
.plugin(tauri_plugin_drag::init())
```

**Step 3: Capabilities**

Add `"drag:default"` (or the permission id documented by the plugin) to `src-tauri/capabilities/default.json`.

**Step 4: Verify compile**

`cd /workspace/src-tauri && cargo check`

Expected: exit 0

**Step 5: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/lib.rs src-tauri/capabilities/default.json package.json package-lock.json
git commit -m "$(cat <<'EOF'
chore: add tauri-plugin-drag for OS file drag-out

EOF
)"
```

---

### Task 7: Wire OS drag-out into pointer-drag controller

**TDD scenario:** UI/integration — judgment; verify manually in Task 8

**Files:**
- Modify: `src/main.js` (`initDragDrop` / `onPointerMove` / `onPointerUp`)

**Step 1: Helpers**

```javascript
function pointerOutsideWindow(x, y) {
  return x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight;
}

async function startOsFileDrag(ids) {
  if (!isTauri || !rootPath || !ids?.length) return false;
  try {
    const absolutePaths = await invoke('absolute_paths_for_drag', {
      root: rootPath,
      relativePaths: ids,
    });
    if (!absolutePaths?.length) return false;
    const { startDrag } = await import('@crabnebula/tauri-plugin-drag');
    // Use bundled app icon; adjust path if plugin requires a filesystem icon
    await startDrag({
      item: absolutePaths,
      icon: 'icons/128x128.png', // resolve to a real asset under src-tauri/icons if required
    });
    return true;
  } catch (err) {
    console.error('OS drag-out failed', err);
    return false;
  }
}
```

If the plugin requires an absolute icon path, add a small command `drag_icon_path()` that returns `app.path().resourceDir()` + icon, or copy a PNG into `public/` and pass its resolved path. Prefer the simplest approach that compiles.

**Step 2: Handoff in `onPointerMove`**

Only for **model** card drags (not folder-card). Track `pointerDrag.allowOsDrag = true` in `startCardPointerDrag`, `false` in `startFolderPointerDrag`.

When `pointerDrag.active && pointerDrag.allowOsDrag && pointerOutsideWindow(e.clientX, e.clientY)`:

1. Snapshot `ids = pointerDrag.ids`
2. Clear `pointerDrag`, remove move/up listeners
3. `currentDragIds = null; endDragUi();`
4. `void startOsFileDrag(ids)`
5. Return (do not call `applyDrop`)

**Step 3: Guard `onPointerUp` / `finishPointerDrag`**

If OS drag already started, ensure no second in-app apply. A `osDragStarted` flag on the drag state is enough.

**Step 4: Commit**

```bash
git add src/main.js
git commit -m "$(cat <<'EOF'
feat: hand off model drags to OS file drag when leaving the window

EOF
)"
```

---

### Task 8: Verification

**TDD scenario:** Verification before completion — run automated tests, then manual Tauri checks

**Step 1: Automated**

```bash
cd /workspace/src-tauri && cargo test -- --nocapture
cd /workspace && npm run build
```

Expected: all Rust tests PASS; Vite build exit 0.

**Step 2: Manual (`npm run tauri dev`)**

Checklist from design:

1. Multi-select → Open in Bambu / Prusa → all files in one session  
2. Single-file open still works  
3. Drag models onto Finder/desktop/Bambu outside the app  
4. Drag to sidebar list/tag still in-app  
5. Leave window then cancel → no metadata changes  
6. Browser mode → slicer items disabled; no OS drag  

**Step 3: Mark plan tracker verify complete** when evidence is green.

---

## Checkpoint / phases

- **Phase A (Tasks 1–4):** Multi-open Bambu + Prusa (usable without drag)  
- **Phase B (Tasks 5–7):** OS drag-out  
- **Phase C (Task 8):** Verify  

If drag plugin install blocks Phase B, ship Phase A first and continue drag after dependency resolves.

## Out of scope (do not implement)

- Preferred-slicer settings  
- Folder-card OS drag-out  
- Changing Start next print beyond accepting the new Bambu invoke shape  
- Browser filesystem drag-out  
