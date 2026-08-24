use crate::convert_3mf::convert_3mf_to_library;
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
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
    known_files: HashSet<String>,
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

fn extension_eq(path: &Path, ext: &str) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case(ext))
        .unwrap_or(false)
}

fn is_stl(path: &Path) -> bool {
    extension_eq(path, "stl")
}

fn is_3mf(path: &Path) -> bool {
    extension_eq(path, "3mf")
}

fn is_watchable(path: &Path) -> bool {
    is_stl(path) || is_3mf(path)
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
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("stl");
    for i in 1..1000 {
        let candidate = dest_dir.join(format!("{stem} ({i}).{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    dest
}

/// Copy an STL into the library, keeping the watch-relative parent folder when present.
/// Returns the library-relative path (forward slashes).
fn import_stl_file(src: &Path, library: &Path, relative_key: &str) -> Result<String, String> {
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
            Ok(_) => return relative_from_library(library, &dest),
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
        } else if path.is_file() && is_watchable(&path) {
            out.push(path);
        }
    }
}

fn baseline_known(watch_path: &Path) -> HashSet<String> {
    let mut known = HashSet::new();
    let mut files = Vec::new();
    collect_watchable_recursive(watch_path, &mut files);
    for path in files {
        if let Some(key) = relative_key(watch_path, &path) {
            known.insert(key);
        }
    }
    known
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
        eprintln!("Could not remove imported file from watch folder {}: {err}", src.display());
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
        if !path.is_file() || !is_watchable(&path) {
            continue;
        }
        let Some(key) = relative_key(&watch_root, &path) else {
            continue;
        };
        let display_name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();

        {
            let mut guard = state.lock().unwrap();
            if guard.known_files.contains(&key) {
                continue;
            }
            guard.known_files.insert(key.clone());
        }

        if is_stl(&path) {
            match import_stl_file(&path, &library, &key) {
                Ok(imported_name) => {
                    remove_from_watch_folder(&path, &watch_root);
                    emit_imported(app, &imported_name, &display_name);
                }
                Err(err) => emit_failed(app, &display_name, err),
            }
            continue;
        }

        if is_3mf(&path) {
            let parent_rel = Path::new(&key)
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .map(|p| normalize_rel(&p.to_string_lossy()))
                .unwrap_or_default();
            match convert_3mf_to_library(&path, &library, &parent_rel) {
                Ok(imported_names) => {
                    remove_from_watch_folder(&path, &watch_root);
                    for imported_name in imported_names {
                        emit_imported(app, &imported_name, &display_name);
                    }
                }
                Err(err) => emit_failed(app, &display_name, err),
            }
        }
    }
}

pub fn stop_folder_watch_internal(state: &SharedWatchState) -> Result<(), String> {
    let mut guard = state.lock().map_err(|e| e.to_string())?;
    guard.watcher = None;
    guard.watch_path = None;
    guard.library_path = None;
    guard.known_files.clear();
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

    let shared = state.inner().clone();
    let app_handle = app.clone();

    let mut watcher = RecommendedWatcher::new(
        move |res: Result<Event, notify::Error>| {
            if let Ok(event) = res {
                let relevant = matches!(
                    event.kind,
                    EventKind::Create(_)
                        | EventKind::Modify(notify::event::ModifyKind::Name(_))
                        | EventKind::Modify(notify::event::ModifyKind::Data(_))
                );
                if relevant {
                    // Brief delay so unzipped files finish writing before we copy.
                    let paths = event.paths;
                    let app_handle = app_handle.clone();
                    let shared = shared.clone();
                    thread::spawn(move || {
                        thread::sleep(Duration::from_millis(250));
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

    let known = baseline_known(&watch);
    let mut guard = state.lock().map_err(|e| e.to_string())?;
    guard.watcher = Some(watcher);
    guard.known_files = known;
    guard.watch_path = Some(watch_path);
    guard.library_path = Some(library_path);
    Ok(())
}

#[tauri::command]
pub fn stop_folder_watch(state: tauri::State<'_, SharedWatchState>) -> Result<(), String> {
    stop_folder_watch_internal(state.inner())
}

#[tauri::command]
pub fn get_folder_watch_status(state: tauri::State<'_, SharedWatchState>) -> Result<WatchStatus, String> {
    let guard = state.lock().map_err(|e| e.to_string())?;
    Ok(WatchStatus {
        active: guard.watcher.is_some(),
        watch_path: guard.watch_path.clone(),
        library_path: guard.library_path.clone(),
    })
}
