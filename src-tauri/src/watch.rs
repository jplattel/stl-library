use crate::model_file::is_model_file;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

#[derive(Default)]
pub struct WatchState {
    watcher: Option<RecommendedWatcher>,
    /// Successfully imported watch-relative keys (forward slashes).
    known_files: HashSet<String>,
    /// Keys currently being imported — avoids duplicate work, not a success marker.
    in_progress: HashSet<String>,
    watch_path: Option<String>,
    library_path: Option<String>,
}

pub type SharedWatchState = Arc<Mutex<WatchState>>;

#[derive(Serialize)]
pub struct WatchStatus {
    pub active: bool,
    pub watch_path: Option<String>,
    pub library_path: Option<String>,
}

fn normalize_rel(path: &str) -> String {
    path.replace('\\', "/")
}

fn relative_key(watch_root: &Path, path: &Path) -> Option<String> {
    path.strip_prefix(watch_root)
        .ok()
        .map(|rel| normalize_rel(&rel.to_string_lossy()))
        .filter(|rel| !rel.is_empty())
}

/// Destination dir under the library for a watch-relative key (`Foo/bar.stl` → `library/Foo`).
fn library_dest_dir(library: &Path, relative_key: &str) -> Result<PathBuf, String> {
    let rel = Path::new(relative_key);
    let parent = rel.parent().filter(|p| !p.as_os_str().is_empty());
    let dest_dir = match parent {
        Some(p) => library.join(p),
        None => library.to_path_buf(),
    };
    if dest_dir != *library {
        fs::create_dir_all(&dest_dir).map_err(|e| format!("Create folder failed: {e}"))?;
    }
    Ok(dest_dir)
}

fn relative_from_library(library: &Path, dest: &Path) -> Result<String, String> {
    dest.strip_prefix(library)
        .map(|p| normalize_rel(&p.to_string_lossy()))
        .map_err(|_| "Destination outside library".to_string())
}

pub(crate) fn unique_dest(dest_dir: &Path, name: &str) -> PathBuf {
    let dest = dest_dir.join(name);
    if !dest.exists() {
        return dest;
    }
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("stl");
    for i in 1..1000 {
        let candidate = dest_dir.join(format!("{stem} ({i}).{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    dest
}

/// Copy a model file into the library, keeping the watch-relative parent folder when present.
/// Returns the library-relative path (forward slashes).
fn import_model_file(src: &Path, library: &Path, relative_key: &str) -> Result<String, String> {
    let name = src
        .file_name()
        .ok_or_else(|| "Invalid file name".to_string())?
        .to_string_lossy()
        .into_owned();
    let dest_dir = library_dest_dir(library, relative_key)?;
    let dest = unique_dest(&dest_dir, &name);
    // Unzip / copy may still be writing — retry briefly.
    let mut last_err = String::from("Copy failed");
    for attempt in 0..6 {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(120 * attempt as u64));
        }
        match fs::copy(src, &dest) {
            Ok(_) => {
                let _ = crate::open_import::stamp_imported_file(&dest);
                return relative_from_library(library, &dest);
            }
            Err(e) => last_err = e.to_string(),
        }
    }
    Err(last_err)
}

fn collect_watchable_recursive(root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_watchable_recursive(&path, out);
        } else if path.is_file() && is_model_file(&path) {
            out.push(path);
        }
    }
}

fn paths_overlap(a: &Path, b: &Path) -> bool {
    let Ok(a_canon) = a.canonicalize() else {
        return false;
    };
    let Ok(b_canon) = b.canonicalize() else {
        return false;
    };
    a_canon == b_canon || a_canon.starts_with(&b_canon) || b_canon.starts_with(&a_canon)
}

fn collect_existing_watchables(watch_path: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    collect_watchable_recursive(watch_path, &mut files);
    files
}

fn emit_imported(app: &AppHandle, imported_name: &str, source: &str) {
    let _ = app.emit(
        "stl-imported",
        serde_json::json!({
            "name": imported_name,
            "source": source,
        }),
    );
}

fn emit_failed(app: &AppHandle, name: &str, error: String) {
    let _ = app.emit(
        "stl-import-failed",
        serde_json::json!({
            "name": name,
            "error": error,
        }),
    );
}

fn expand_event_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for path in paths {
        if path.is_dir() {
            // Unzip often creates a folder first — scan it for STL/3MF.
            collect_watchable_recursive(&path, &mut out);
        } else if path.is_file() {
            out.push(path);
        }
    }
    out
}

fn remove_from_watch_folder(src: &Path, watch_root: &Path) {
    // Only delete files that still live under the watch root.
    if src.strip_prefix(watch_root).is_err() {
        return;
    }
    if let Err(err) = fs::remove_file(src) {
        eprintln!(
            "Could not remove imported file from watch folder {}: {err}",
            src.display()
        );
        return;
    }

    // Clean up empty unzip folders, but never remove the watch root itself.
    let mut parent = src.parent().map(Path::to_path_buf);
    while let Some(dir) = parent {
        if dir == watch_root {
            break;
        }
        if dir.strip_prefix(watch_root).is_err() {
            break;
        }
        match fs::remove_dir(&dir) {
            Ok(()) => parent = dir.parent().map(Path::to_path_buf),
            Err(_) => break, // not empty or not removable
        }
    }
}

fn try_claim_import(state: &SharedWatchState, key: &str) -> bool {
    let mut guard = state.lock().unwrap();
    if guard.known_files.contains(key) || guard.in_progress.contains(key) {
        return false;
    }
    guard.in_progress.insert(key.to_string());
    true
}

fn finish_import(state: &SharedWatchState, key: &str, success: bool) {
    let mut guard = state.lock().unwrap();
    guard.in_progress.remove(key);
    if success {
        guard.known_files.insert(key.to_string());
    }
}

fn import_watchable_path(
    app: &AppHandle,
    state: &SharedWatchState,
    path: &Path,
    library: &Path,
    watch_root: &Path,
) {
    if !path.is_file() || !is_model_file(path) {
        return;
    }
    let Some(key) = relative_key(watch_root, path) else {
        return;
    };
    if !try_claim_import(state, &key) {
        return;
    }

    let display_name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();

    // Downloads (and unzips) keep writing after the first event fires. Wait for
    // the size to stop changing so we copy the finished model, not a partial one.
    if !crate::open_import::wait_until_file_settled(path) {
        // Give up quietly: the writer is still active, so further modify events
        // will pick this path up again once the file is complete.
        finish_import(state, &key, false);
        eprintln!("Still being written, will retry: {}", path.display());
        return;
    }

    let result = import_model_file(path, library, &key);
    let success = result.is_ok();
    finish_import(state, &key, success);
    match result {
        Ok(imported_name) => {
            remove_from_watch_folder(path, watch_root);
            emit_imported(app, &imported_name, &display_name);
        }
        Err(err) => emit_failed(app, &display_name, err),
    }
}

fn handle_watch_event(app: &AppHandle, state: &SharedWatchState, paths: Vec<PathBuf>) {
    let (library_path, watch_path) = {
        let guard = state.lock().unwrap();
        (guard.library_path.clone(), guard.watch_path.clone())
    };
    let (Some(library_path), Some(watch_path)) = (library_path, watch_path) else {
        return;
    };
    let library = PathBuf::from(&library_path);
    let watch_root = PathBuf::from(&watch_path);

    for path in expand_event_paths(paths) {
        import_watchable_path(app, state, &path, &library, &watch_root);
    }
}

pub fn stop_folder_watch_internal(state: &SharedWatchState) -> Result<(), String> {
    let mut guard = state.lock().map_err(|e| e.to_string())?;
    guard.watcher = None;
    guard.watch_path = None;
    guard.library_path = None;
    guard.known_files.clear();
    guard.in_progress.clear();
    Ok(())
}

#[tauri::command]
pub fn start_folder_watch(
    app: AppHandle,
    state: tauri::State<'_, SharedWatchState>,
    watch_path: String,
    library_path: String,
) -> Result<(), String> {
    stop_folder_watch_internal(state.inner())?;

    let watch = PathBuf::from(&watch_path);
    let library = PathBuf::from(&library_path);
    if !watch.is_dir() {
        return Err("Watch folder does not exist".into());
    }
    if !library.is_dir() {
        return Err("Library folder does not exist".into());
    }
    if paths_overlap(&watch, &library) {
        return Err("Watch folder cannot be the same as (or inside) your library folder".into());
    }

    let shared = state.inner().clone();
    let app_handle = app.clone();

    let mut watcher = RecommendedWatcher::new(
        move |res: Result<Event, notify::Error>| {
            if let Ok(event) = res {
                // Broad filter: editors differ (create vs modify vs rename-on-save).
                if event.kind.is_create() || event.kind.is_modify() {
                    let has_dir = event.paths.iter().any(|p| p.is_dir());
                    let delay_ms = if has_dir { 800 } else { 300 };
                    let paths = event.paths;
                    let app_handle = app_handle.clone();
                    let shared = shared.clone();
                    thread::spawn(move || {
                        thread::sleep(Duration::from_millis(delay_ms));
                        handle_watch_event(&app_handle, &shared, paths);
                    });
                }
            }
        },
        Config::default(),
    )
    .map_err(|e| e.to_string())?;

    watcher
        .watch(&watch, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;

    {
        let mut guard = state.lock().map_err(|e| e.to_string())?;
        guard.watcher = Some(watcher);
        guard.known_files.clear();
        guard.in_progress.clear();
        guard.watch_path = Some(watch_path);
        guard.library_path = Some(library_path);
    }

    // Import files already sitting in the watch folder (not only future drops).
    let existing = collect_existing_watchables(&watch);
    if !existing.is_empty() {
        handle_watch_event(&app, state.inner(), existing);
    }

    Ok(())
}

#[tauri::command]
pub fn stop_folder_watch(state: tauri::State<'_, SharedWatchState>) -> Result<(), String> {
    stop_folder_watch_internal(state.inner())
}

#[tauri::command]
pub fn get_folder_watch_status(
    state: tauri::State<'_, SharedWatchState>,
) -> Result<WatchStatus, String> {
    let guard = state.lock().map_err(|e| e.to_string())?;
    Ok(WatchStatus {
        active: guard.watcher.is_some(),
        watch_path: guard.watch_path.clone(),
        library_path: guard.library_path.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("stl-watch-{label}-{nanos}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn import_stl_copies_from_watch_folder_into_library() {
        let watch = temp_dir("watch");
        let library = temp_dir("library");
        let src = watch.join("part.stl");
        fs::write(&src, b"solid part").unwrap();

        let rel = import_model_file(&src, &library, "part.stl").unwrap();
        assert_eq!(rel, "part.stl");
        assert!(library.join("part.stl").is_file());

        remove_from_watch_folder(&src, &watch);
        assert!(!src.exists());

        let _ = fs::remove_dir_all(&watch);
        let _ = fs::remove_dir_all(&library);
    }

    #[test]
    fn import_3mf_copies_archive_instead_of_converting() {
        let watch = temp_dir("watch-3mf");
        let library = temp_dir("library-3mf");
        let src = watch.join("model.3mf");
        fs::write(&src, b"pk-fake-3mf").unwrap();

        let rel = import_model_file(&src, &library, "model.3mf").unwrap();
        assert_eq!(rel, "model.3mf");
        assert_eq!(fs::read(library.join("model.3mf")).unwrap(), b"pk-fake-3mf");
        assert!(!library.join("model.stl").exists());
        assert!(!library.join("model_1.stl").exists());

        remove_from_watch_folder(&src, &watch);
        assert!(!src.exists());

        let _ = fs::remove_dir_all(&watch);
        let _ = fs::remove_dir_all(&library);
    }

    #[test]
    fn import_3mf_renames_on_name_clash() {
        let watch = temp_dir("watch-clash");
        let library = temp_dir("library-clash");
        fs::write(library.join("model.3mf"), b"existing").unwrap();
        let src = watch.join("model.3mf");
        fs::write(&src, b"new").unwrap();

        let rel = import_model_file(&src, &library, "model.3mf").unwrap();
        assert_eq!(rel, "model (1).3mf");
        assert_eq!(fs::read(library.join("model.3mf")).unwrap(), b"existing");
        assert_eq!(fs::read(library.join("model (1).3mf")).unwrap(), b"new");

        let _ = fs::remove_dir_all(&watch);
        let _ = fs::remove_dir_all(&library);
    }

    #[test]
    fn import_3mf_keeps_parent_folder() {
        let watch = temp_dir("watch-nested");
        let library = temp_dir("library-nested");
        let nested = watch.join("Unzipped");
        fs::create_dir_all(&nested).unwrap();
        let src = nested.join("part.3mf");
        fs::write(&src, b"nested-3mf").unwrap();

        let rel = import_model_file(&src, &library, "Unzipped/part.3mf").unwrap();
        assert_eq!(rel, "Unzipped/part.3mf");
        assert!(library.join("Unzipped/part.3mf").is_file());

        let _ = fs::remove_dir_all(&watch);
        let _ = fs::remove_dir_all(&library);
    }

    #[test]
    fn failed_import_does_not_block_retry() {
        let state: SharedWatchState = Arc::new(Mutex::new(WatchState::default()));

        assert!(try_claim_import(&state, "retry.stl"));
        finish_import(&state, "retry.stl", false);

        let guard = state.lock().unwrap();
        assert!(!guard.known_files.contains("retry.stl"));
        assert!(!guard.in_progress.contains("retry.stl"));
        drop(guard);

        assert!(try_claim_import(&state, "retry.stl"));
        finish_import(&state, "retry.stl", true);
        assert!(state.lock().unwrap().known_files.contains("retry.stl"));
    }

    #[test]
    fn collect_existing_watchables_finds_nested_stls() {
        let watch = temp_dir("nested");
        let nested = watch.join("unzipped");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("a.stl"), b"a").unwrap();
        fs::write(watch.join("b.3mf"), b"not real 3mf").unwrap();

        let mut found = Vec::new();
        collect_watchable_recursive(&watch, &mut found);
        assert_eq!(found.len(), 2);
        let _ = fs::remove_dir_all(&watch);
    }
}
