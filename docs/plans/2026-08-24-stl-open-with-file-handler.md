# STL Open With / file handler Implementation Plan

**Status:** Implemented (Tasks 1–7). Automated: `cargo test` 20/20. Remaining: manual packaged Open With checklist on a real OS install.

> **REQUIRED SUB-SKILL:** Use the executing-plans skill to implement this plan task-by-task.

**Goal:** Register STL Library as an OS `.stl` Open With handler that copies opened files into the library root (auto-rename on clash), prompting for a library folder when none is set, and forwarding opens into a single running instance.

**Architecture:** Bundle `fileAssociations` for `.stl`. Collect absolute STL paths from process args (cold start) and `tauri-plugin-single-instance` (warm start). Queue paths until the frontend is ready; frontend ensures `rootPath` (Choose folder if missing), then invokes `import_opened_stls`, which reuses watch-style copy + `unique_dest` into the library root **without** deleting the source, and emits existing `stl-imported` / `stl-import-failed` events.

**Tech Stack:** Tauri 2, `tauri-plugin-single-instance`, Rust (`src-tauri`), Vite frontend (`src/main.js`)

**Design:** `docs/plans/2026-08-24-stl-open-with-file-handler-design.md`

**Worktree:** `/workspace/.worktrees/stl-open-with` on branch `feature/stl-open-with-file-handler`

---

### Task 1: Library-root copy helper (TDD)

**TDD scenario:** New feature — full TDD cycle

**Files:**
- Modify: `src-tauri/src/watch.rs` (export helpers used by open-import)
- Create or modify: `src-tauri/src/open_import.rs` (preferred new module) + `src-tauri/src/lib.rs` (`mod open_import;`)
- Test: unit tests in `open_import.rs` (`#[cfg(test)]`)

**Step 1: Write the failing tests**

In `src-tauri/src/open_import.rs`:

```rust
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Copy an STL into the library root with collision-safe rename.
/// Does not delete or move `src`. Returns library-relative path (forward slashes).
pub fn copy_stl_to_library_root(src: &Path, library: &Path) -> Result<String, String> {
    todo!()
}

pub fn filter_stl_paths(paths: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
    todo!()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("stl-open-{label}-{nanos}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn copies_into_library_root_and_leaves_source() {
        let library = temp_dir("lib");
        let src_dir = temp_dir("src");
        let src = src_dir.join("model.stl");
        fs::write(&src, b"solid model").unwrap();

        let rel = copy_stl_to_library_root(&src, &library).unwrap();
        assert_eq!(rel, "model.stl");
        assert_eq!(fs::read(library.join("model.stl")).unwrap(), b"solid model");
        assert!(src.is_file(), "source must remain");
        let _ = fs::remove_dir_all(&library);
        let _ = fs::remove_dir_all(&src_dir);
    }

    #[test]
    fn auto_renames_on_name_clash() {
        let library = temp_dir("clash");
        let src_dir = temp_dir("src2");
        fs::write(library.join("model.stl"), b"existing").unwrap();
        let src = src_dir.join("model.stl");
        fs::write(&src, b"new").unwrap();

        let rel = copy_stl_to_library_root(&src, &library).unwrap();
        assert_eq!(rel, "model (1).stl");
        assert_eq!(fs::read(library.join("model.stl")).unwrap(), b"existing");
        assert_eq!(fs::read(library.join("model (1).stl")).unwrap(), b"new");
        let _ = fs::remove_dir_all(&library);
        let _ = fs::remove_dir_all(&src_dir);
    }

    #[test]
    fn rejects_non_stl() {
        let library = temp_dir("nonstl");
        let src_dir = temp_dir("src3");
        let src = src_dir.join("notes.txt");
        fs::write(&src, b"nope").unwrap();
        assert!(copy_stl_to_library_root(&src, &library).is_err());
        assert!(!library.join("notes.txt").exists());
        let _ = fs::remove_dir_all(&library);
        let _ = fs::remove_dir_all(&src_dir);
    }

    #[test]
    fn filter_keeps_only_stl_paths() {
        let paths = filter_stl_paths(vec![
            PathBuf::from("/tmp/a.stl"),
            PathBuf::from("/tmp/b.STL"),
            PathBuf::from("/tmp/c.txt"),
            PathBuf::from("/tmp/app"),
        ]);
        assert_eq!(
            paths,
            vec![PathBuf::from("/tmp/a.stl"), PathBuf::from("/tmp/b.STL")]
        );
    }
}
```

Also in `lib.rs` add `mod open_import;` near the other `mod` lines.

**Step 2: Run tests to verify they fail**

Run: `cd src-tauri && cargo test copy_stl_to_library_root -- --nocapture`

Expected: FAIL (todo! / compile errors / assertion failures)

**Step 3: Write minimal implementation**

Reuse `unique_dest` from `watch.rs` by making it `pub(crate)` (and any tiny helpers needed), then implement:

```rust
// watch.rs — change:
pub(crate) fn unique_dest(dest_dir: &Path, name: &str) -> PathBuf { /* unchanged body */ }

// open_import.rs
use crate::watch::unique_dest;
use std::fs;
use std::path::{Path, PathBuf};

fn is_stl(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("stl"))
        .unwrap_or(false)
}

pub fn filter_stl_paths(paths: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
    paths.into_iter().filter(|p| is_stl(p)).collect()
}

pub fn copy_stl_to_library_root(src: &Path, library: &Path) -> Result<String, String> {
    if !is_stl(src) {
        return Err("Not an STL file".into());
    }
    if !src.is_file() {
        return Err("Source is not a file".into());
    }
    if !library.is_dir() {
        return Err("Library path is not a directory".into());
    }
    let name = src
        .file_name()
        .ok_or_else(|| "Invalid file name".to_string())?
        .to_string_lossy()
        .into_owned();
    let dest = unique_dest(library, &name);
    fs::copy(src, &dest).map_err(|e| e.to_string())?;
    dest.file_name()
        .map(|n| n.to_string_lossy().replace('\\', "/"))
        .ok_or_else(|| "Invalid destination".into())
}
```

For root copies the relative path is just the filename (matches watch’s root-key behavior).

**Step 4: Run tests to verify they pass**

Run: `cd src-tauri && cargo test --open_import -- --nocapture`  
(or `cargo test copy_stl -- --nocapture`)

Expected: PASS for the four tests above; existing `create_folder_with_items_tests` still pass.

**Step 5: Commit**

```bash
git add src-tauri/src/open_import.rs src-tauri/src/watch.rs src-tauri/src/lib.rs
git commit -m "Add library-root STL copy helper with clash rename."
```

---

### Task 2: `import_opened_stls` command + events

**TDD scenario:** New feature — full TDD cycle (pure logic tested; command wires AppHandle emit)

**Files:**
- Modify: `src-tauri/src/open_import.rs`
- Modify: `src-tauri/src/lib.rs` (register command)
- Modify: `src-tauri/capabilities/default.json` only if a new permission is required (usually not for custom commands)

**Step 1: Write failing test for batch import results**

```rust
#[derive(Debug, PartialEq, Eq)]
pub struct OpenImportItem {
    pub source_name: String,
    pub imported_relative: Option<String>,
    pub error: Option<String>,
}

pub fn import_paths_to_library(paths: &[PathBuf], library: &Path) -> Vec<OpenImportItem> {
    todo!()
}

#[test]
fn import_paths_reports_success_and_failure() {
    let library = temp_dir("batch");
    let src_dir = temp_dir("batchsrc");
    let ok = src_dir.join("ok.stl");
    let bad = src_dir.join("bad.txt");
    fs::write(&ok, b"ok").unwrap();
    fs::write(&bad, b"x").unwrap();

    let results = import_paths_to_library(&[ok.clone(), bad.clone()], &library);
    assert_eq!(results.len(), 2);
    assert_eq!(results[0].imported_relative.as_deref(), Some("ok.stl"));
    assert!(results[1].error.is_some());
    assert!(ok.is_file());
    let _ = fs::remove_dir_all(&library);
    let _ = fs::remove_dir_all(&src_dir);
}
```

**Step 2: Run test — expect FAIL**

`cd src-tauri && cargo test import_paths_reports -- --nocapture`

**Step 3: Implement batch helper + Tauri command**

```rust
pub fn import_paths_to_library(paths: &[PathBuf], library: &Path) -> Vec<OpenImportItem> {
    paths
        .iter()
        .map(|src| {
            let source_name = src
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| src.display().to_string());
            match copy_stl_to_library_root(src, library) {
                Ok(imported_relative) => OpenImportItem {
                    source_name,
                    imported_relative: Some(imported_relative),
                    error: None,
                },
                Err(error) => OpenImportItem {
                    source_name,
                    imported_relative: None,
                    error: Some(error),
                },
            }
        })
        .collect()
}

#[tauri::command]
pub fn import_opened_stls(
    app: tauri::AppHandle,
    paths: Vec<String>,
    library: String,
) -> Result<Vec<String>, String> {
    use tauri::Emitter;
    let library = PathBuf::from(library);
    if !library.is_dir() {
        return Err("Library path is not a directory".into());
    }
    let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let stls = filter_stl_paths(path_bufs);
    let mut imported = Vec::new();
    for item in import_paths_to_library(&stls, &library) {
        if let Some(rel) = &item.imported_relative {
            let _ = app.emit(
                "stl-imported",
                serde_json::json!({ "name": rel, "source": item.source_name }),
            );
            imported.push(rel.clone());
        } else if let Some(error) = item.error {
            let _ = app.emit(
                "stl-import-failed",
                serde_json::json!({ "name": item.source_name, "error": error }),
            );
        }
    }
    Ok(imported)
}
```

In `lib.rs` `invoke_handler`, add `import_opened_stls` (import the fn from `open_import`).

**Step 4: Run tests**

`cd src-tauri && cargo test import_paths -- --nocapture`  
Expected: PASS. Also `cargo test` for full suite.

**Step 5: Commit**

```bash
git add src-tauri/src/open_import.rs src-tauri/src/lib.rs
git commit -m "Add import_opened_stls command emitting existing import events."
```

---

### Task 3: Register `.stl` file association

**TDD scenario:** Trivial change — use judgment (config only)

**Files:**
- Modify: `src-tauri/tauri.conf.json`

**Step 1: Add fileAssociations under `bundle`**

```json
"bundle": {
  "active": true,
  "targets": "all",
  "icon": [ /* unchanged */ ],
  "fileAssociations": [
    {
      "ext": ["stl"],
      "name": "STL Model",
      "description": "Stereolithography model",
      "mimeType": "model/stl",
      "role": "Editor"
    }
  ]
}
```

(Match Tauri 2 schema fields used by the API example: at minimum `ext`; include `mimeType` / `name` / `role` when the schema allows.)

**Step 2: Validate config**

Run: `cd src-tauri && cargo check`  
(or `npm run tauri build -- --no-bundle` if cargo alone is insufficient)

Expected: config parses; project compiles.

**Step 3: Commit**

```bash
git add src-tauri/tauri.conf.json
git commit -m "Register STL Library as an Open With handler for .stl."
```

---

### Task 4: Single-instance + pending open queue

**TDD scenario:** New feature — unit-test path filtering/queue; wire plugin manually

**Files:**
- Modify: `src-tauri/Cargo.toml` — add `tauri-plugin-single-instance = "2"`
- Modify: `package.json` / lockfile if `npm run tauri add single-instance` updates JS (plugin is Rust-only; usually Cargo only)
- Modify: `src-tauri/src/lib.rs` — plugin init, pending state, `take_pending_open_paths` command
- Optional: `src-tauri/src/open_import.rs` — `collect_stl_args(args: &[String]) -> Vec<PathBuf>`

**Step 1: Failing test for argv collection**

```rust
pub fn collect_stl_args(args: &[String]) -> Vec<PathBuf> {
    todo!()
}

#[test]
fn collect_stl_args_skips_binary_and_flags() {
    let args = vec![
        "/Applications/STL Library.app/Contents/MacOS/stl-library".into(),
        "--some-flag".into(),
        "/Users/me/Downloads/part.stl".into(),
        "/Users/me/Notes.txt".into(),
    ];
    assert_eq!(
        collect_stl_args(&args),
        vec![PathBuf::from("/Users/me/Downloads/part.stl")]
    );
}
```

**Step 2: Implement collector**

```rust
pub fn collect_stl_args(args: &[String]) -> Vec<PathBuf> {
    filter_stl_paths(
        args.iter()
            .skip(1) // argv0
            .filter(|a| !a.starts_with('-'))
            .map(PathBuf::from),
    )
}
```

**Step 3: Pending queue + commands + plugin**

In `lib.rs`:

```rust
use std::sync::{Arc, Mutex};
use tauri::Manager;

#[derive(Default)]
struct PendingOpenPaths(Mutex<Vec<String>>);

fn push_pending_opens(app: &tauri::AppHandle, paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    let strings: Vec<String> = paths
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    if let Some(state) = app.try_state::<PendingOpenPaths>() {
        let mut guard = state.0.lock().unwrap();
        guard.extend(strings.iter().cloned());
    }
    let _ = app.emit(
        "stl-open-request",
        serde_json::json!({ "paths": strings }),
    );
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn take_pending_open_paths(state: tauri::State<'_, PendingOpenPaths>) -> Vec<String> {
    let mut guard = state.0.lock().unwrap();
    std::mem::take(&mut *guard)
}
```

Wire builder (desktop):

```rust
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_drag::init())
        .manage(PendingOpenPaths::default())
        .manage(Arc::new(Mutex::new(WatchState::default())) as SharedWatchState);

    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let paths = open_import::collect_stl_args(&argv);
            push_pending_opens(&app, paths);
        }));
    }

    builder
        .setup(|app| {
            let paths = open_import::collect_stl_args(
                &std::env::args().collect::<Vec<_>>(),
            );
            push_pending_opens(&app.handle(), paths);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // ...existing...,
            import_opened_stls,
            take_pending_open_paths,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
```

**Note:** Avoid double-processing: `setup` queues cold-start args; single-instance callback handles subsequent launches. Frontend should `take_pending_open_paths` once on ready **and** listen for `stl-open-request` (dedupe by path set).

**Step 4: Run tests + check**

`cd src-tauri && cargo test collect_stl_args -- --nocapture && cargo check`

Expected: PASS / compiles. If `cargo` missing in the agent environment, implement fully and note manual verification on a machine with Rust.

**Step 5: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/lib.rs src-tauri/src/open_import.rs
git commit -m "Queue Open With STL paths via single-instance and startup args."
```

---

### Task 5: Frontend open-with handler

**TDD scenario:** Modifying untested UI code — manual verification; keep logic small and pure where possible

**Files:**
- Modify: `src/main.js` (near `initFolderWatch` / `init`)

**Step 1: Add open-request handling**

After folder restore + watch init, process opens:

```javascript
let handlingOpenPaths = false;
const queuedOpenPaths = [];

async function ensureLibraryForOpen() {
  if (rootPath && (await invoke('folder_exists', { path: rootPath }))) {
    return rootPath;
  }
  // Reuse dialog; pickFolder returns void today — refactor slightly:
  const selected = await open({
    directory: true,
    multiple: false,
    title: 'Choose STL folder',
  });
  if (!selected) {
    alert('Choose a library folder to import opened STLs.');
    return null;
  }
  rootPath = selected;
  rootHandle = null;
  await saveRootPath(rootPath);
  setFolderDisplay(folderLabel(), rootPath);
  emptyState.innerHTML = INITIAL_EMPTY_HTML;
  rescanBtn.disabled = false;
  await scanAndRender();
  await restartWatchIfEnabled();
  return rootPath;
}

async function handleOpenWithPaths(paths) {
  const list = [...new Set((paths || []).filter(Boolean))];
  if (!list.length) return;
  if (handlingOpenPaths) {
    queuedOpenPaths.push(...list);
    return;
  }
  handlingOpenPaths = true;
  try {
    const library = await ensureLibraryForOpen();
    if (!library) return;
    await invoke('import_opened_stls', { paths: list, library });
    // stl-imported listener already toasts/focuses via queueImportedFile
  } catch (err) {
    console.error(err);
    alert(typeof err === 'string' ? err : (err?.message || 'Could not import opened STL.'));
  } finally {
    handlingOpenPaths = false;
    if (queuedOpenPaths.length) {
      const next = queuedOpenPaths.splice(0, queuedOpenPaths.length);
      await handleOpenWithPaths(next);
    }
  }
}

async function initOpenWithHandler() {
  if (!isTauri) return;
  const { listen } = await import('@tauri-apps/api/event');
  await listen('stl-open-request', (event) => {
    handleOpenWithPaths(event.payload?.paths || []);
  });
  const pending = await invoke('take_pending_open_paths');
  await handleOpenWithPaths(pending);
}
```

Call `await initOpenWithHandler();` at end of `init()` after `initFolderWatch()`.

**Step 2: Manual smoke (dev)**

With Tauri available:

1. `npm run tauri dev`
2. From another terminal, invoke the import command path by opening a test STL if OS wiring works in dev; otherwise call from DevTools:

```js
await window.__TAURI__.core.invoke('import_opened_stls', {
  paths: ['/absolute/path/to/test.stl'],
  library: '<current-library-path>',
});
```

Expected: copy appears at library root, toast + selection flash; source file unchanged.

**Step 3: Commit**

```bash
git add src/main.js
git commit -m "Handle OS Open With paths: prompt for library and import copies."
```

---

### Task 6: README + packaged verification notes

**TDD scenario:** Trivial change — docs

**Files:**
- Modify: `README.md`

**Step 1: Document the feature**

Add under Features:

- **Open With / STL handler**: OS can open `.stl` files with STL Library; files are **copied** into the library root (auto-renamed on clash). If no library folder is set, the app prompts first. Requires a **packaged** build for file-association registration; single-instance forwards opens into the running app.

Add a short “File association” note under Development/Build: rebuild/install the app after changing associations; on macOS use Open With → Always Open With if needed.

**Step 2: Commit**

```bash
git add README.md
git commit -m "Document STL Open With / file handler behavior."
```

---

### Task 7: End-to-end verification checklist

**TDD scenario:** Verification before completion

Run through (packaged build preferred for association tests):

1. Cold start Open With → file copied to library root; toast + focus.
2. Warm start Open With → no second window; import in existing session.
3. No `rootPath` → Choose folder → import after selection.
4. Cancel folder prompt → no copy; alert shown.
5. Name clash → `name (N).stl`; original library file unchanged; source unchanged.
6. Multi-file open → all valid STLs imported.
7. Non-STL in args → ignored / failed without crash.

If `cargo` is available: `cd src-tauri && cargo test`

**Do not claim done until checklist items pass or failures are explicitly reported.**

---

## Execution handoff

Plan complete and saved to `docs/plans/2026-08-24-stl-open-with-file-handler.md`.

**Two execution options:**

1. **Subagent-Driven (this session)** — Fresh subagent per task with two-stage review. Better for plans with many independent tasks. → `/skill:subagent-driven-development`
2. **Parallel Session (separate)** — Batch execution with human review checkpoints in the worktree. → new session uses `/skill:executing-plans`

**Which approach?**
