mod convert_3mf;
mod model_file;
mod open_import;
mod watch;

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};
use watch::{
    get_folder_watch_status, start_folder_watch, stop_folder_watch, SharedWatchState, WatchState,
};

#[derive(Default)]
struct PendingOpenPaths(Mutex<Vec<String>>);

fn push_pending_opens(app: &tauri::AppHandle, paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    let strings: Vec<String> = paths
        .into_iter()
        .map(|p| {
            open_import::normalize_open_path(p)
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    let fresh = if let Some(state) = app.try_state::<PendingOpenPaths>() {
        let mut guard = state.0.lock().unwrap();
        let mut fresh = Vec::new();
        for path in strings {
            if !guard.iter().any(|existing| existing == &path) {
                guard.push(path.clone());
                fresh.push(path);
            }
        }
        fresh
    } else {
        strings
    };
    if fresh.is_empty() {
        return;
    }
    let _ = app.emit("stl-open-request", serde_json::json!({ "paths": fresh }));
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn take_pending_open_paths(state: tauri::State<'_, PendingOpenPaths>) -> Vec<String> {
    let mut guard = state.0.lock().unwrap();
    std::mem::take(&mut *guard)
}

#[derive(Serialize)]
struct StlFile {
    id: String,
    name: String,
    path: String,
    size: u64,
    /// Unix ms — birth time when available, else modified time.
    created_ms: u64,
    modified_ms: u64,
}

fn file_times(meta: &fs::Metadata) -> (u64, u64) {
    use std::time::{SystemTime, UNIX_EPOCH};
    let to_ms = |t: SystemTime| {
        t.duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    };
    let modified_ms = meta.modified().map(to_ms).unwrap_or(0);
    let created_ms = meta.created().map(to_ms).unwrap_or(modified_ms);
    (created_ms, modified_ms)
}

/// Dot-prefixed entries are app bookkeeping, never library content.
fn is_hidden_entry(entry: &fs::DirEntry) -> bool {
    entry.file_name().to_string_lossy().starts_with('.')
}

fn scan_dir(root: &Path, prefix: &str, results: &mut Vec<StlFile>) -> Result<(), String> {
    let entries = fs::read_dir(root).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        // Dot-prefixed entries are app bookkeeping (e.g. `.trash`), not library
        // content. Walking into them would resurface deleted models.
        if is_hidden_entry(&entry) {
            continue;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            let sub_prefix = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            scan_dir(&path, &sub_prefix, results)?;
        } else if model_file::is_model_file(&path) {
            let rel_path = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            let meta = entry.metadata().map_err(|e| e.to_string())?;
            let size = meta.len();
            let (created_ms, modified_ms) = file_times(&meta);
            results.push(StlFile {
                id: rel_path.clone(),
                name,
                path: rel_path,
                size,
                created_ms,
                modified_ms,
            });
        }
    }
    Ok(())
}

#[tauri::command]
fn scan_stl_folder(root: String) -> Result<Vec<StlFile>, String> {
    let root_path = PathBuf::from(&root);
    if !root_path.is_dir() {
        return Err("Path is not a directory".into());
    }
    let mut results = Vec::new();
    scan_dir(&root_path, "", &mut results)?;
    Ok(results)
}

#[tauri::command]
fn read_stl_file(root: String, relative_path: String) -> Result<Vec<u8>, String> {
    let file_path = canonical_stl_path(&root, &relative_path)?;
    fs::read(&file_path).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_preview_mesh(
    root: String,
    relative_path: String,
    max_triangles: Option<u32>,
) -> Result<Vec<u8>, String> {
    let file_path = canonical_stl_path(&root, &relative_path)?;
    convert_3mf::preview_stl_bytes(&file_path, max_triangles)
}

#[tauri::command]
fn folder_exists(path: String) -> bool {
    Path::new(&path).is_dir()
}

/// `Path::canonicalize`, but tolerant of paths that do not exist yet: the
/// nearest existing ancestor is resolved (following symlinks) and the missing
/// tail is re-appended. Keeps containment checks correct on macOS, where
/// `/var` and `/tmp` are symlinks, for destinations created later.
fn canonicalize_allow_missing(path: &Path) -> PathBuf {
    let mut current = path;
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(canonical) = current.canonicalize() {
            let mut out = canonical;
            for part in missing.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match (current.parent(), current.file_name()) {
            (Some(parent), Some(name)) => {
                missing.push(name.to_os_string());
                current = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

fn canonical_stl_path(root: &str, relative_path: &str) -> Result<PathBuf, String> {
    let root_path = PathBuf::from(root);
    let file_path = root_path.join(relative_path);

    let canonical_root = root_path.canonicalize().map_err(|e| e.to_string())?;
    let canonical_file = file_path.canonicalize().map_err(|e| e.to_string())?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err("Path traversal denied".into());
    }
    // Trashed files are app bookkeeping: only `restore_trashed_file` may touch
    // them, so move/rename/delete/open can never reach into the trash.
    if canonical_file.starts_with(canonical_root.join(TRASH_DIR_NAME)) {
        return Err("File is in the trash".into());
    }
    if !canonical_file.is_file() {
        return Err("File not found".into());
    }
    Ok(canonical_file)
}

fn resolve_library_file_paths(
    root: &str,
    relative_paths: &[String],
) -> Result<Vec<PathBuf>, String> {
    if relative_paths.is_empty() {
        return Err("No files selected".into());
    }
    let mut out = Vec::with_capacity(relative_paths.len());
    for rel in relative_paths {
        if let Ok(path) = canonical_stl_path(root, rel) {
            out.push(path);
        }
    }
    if out.is_empty() {
        return Err("No valid files".into());
    }
    Ok(out)
}

fn path_strings(files: &[PathBuf]) -> Vec<String> {
    files
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
}

#[tauri::command]
fn absolute_paths_for_drag(
    root: String,
    relative_paths: Vec<String>,
) -> Result<Vec<String>, String> {
    Ok(path_strings(&resolve_library_file_paths(
        &root,
        &relative_paths,
    )?))
}

fn try_spawn(exe: &str, args: &[&str]) -> Result<(), String> {
    Command::new(exe)
        .args(args)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Spawn `exe` with `prefix` args followed by all `paths`.
fn try_spawn_with_paths(exe: &str, prefix: &[&str], paths: &[String]) -> Result<(), String> {
    let mut args: Vec<&str> = prefix.to_vec();
    for p in paths {
        args.push(p.as_str());
    }
    try_spawn(exe, &args)
}

#[cfg(target_os = "macos")]
fn open_status_ok(args: &[&str]) -> bool {
    Command::new("open")
        .args(args)
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn open_status_ok_with_paths(prefix: &[&str], paths: &[String]) -> bool {
    let mut args: Vec<&str> = prefix.to_vec();
    for p in paths {
        args.push(p.as_str());
    }
    open_status_ok(&args)
}

/// file:// URL for local paths (Bambu URL handlers expect a URL, not a bare path).
fn path_as_file_url(file: &Path) -> String {
    let abs = file.canonicalize().unwrap_or_else(|_| file.to_path_buf());
    #[cfg(windows)]
    {
        let s = abs.to_string_lossy().replace('\\', "/");
        // file:///C:/Users/...
        if s.starts_with('/') {
            format!("file://{s}")
        } else {
            format!("file:///{s}")
        }
    }
    #[cfg(not(windows))]
    {
        format!("file://{}", abs.to_string_lossy())
    }
}

fn percent_encode_url(url: &str) -> String {
    let mut out = String::with_capacity(url.len() * 2);
    for b in url.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' | b':' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn launch_bambu_studio(files: &[PathBuf]) -> Result<(), String> {
    if files.is_empty() {
        return Err("No files selected".into());
    }
    let paths = path_strings(files);
    let err_msg = "Bambu Studio not found. Tried bundle ID, app names, and bambustudio URL scheme. Install from bambulab.com or open the .stl manually once.";

    #[cfg(target_os = "macos")]
    {
        // Bundle ID is more reliable than display name (app may be BambuStudio.app).
        if open_status_ok_with_paths(&["-b", "com.bambulab.bambu-studio", "--"], &paths) {
            return Ok(());
        }
        for app_name in ["BambuStudio", "Bambu Studio"] {
            if open_status_ok_with_paths(&["-a", app_name, "--"], &paths) {
                return Ok(());
            }
        }
        for direct in [
            "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio",
            "/Applications/Bambu Studio.app/Contents/MacOS/Bambu Studio",
        ] {
            if Path::new(direct).exists() && try_spawn_with_paths(direct, &[], &paths).is_ok() {
                return Ok(());
            }
        }
        // URL schemes are single-file only.
        if files.len() == 1 {
            let file_url = path_as_file_url(&files[0]);
            let scheme = format!("bambustudioopen://{}", percent_encode_url(&file_url));
            if open_status_ok(&[&scheme]) {
                return Ok(());
            }
        }
        return Err(err_msg.into());
    }

    #[cfg(target_os = "windows")]
    {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push(
                PathBuf::from(&pf)
                    .join("Bambu Studio")
                    .join("bambu-studio.exe"),
            );
            candidates.push(
                PathBuf::from(&pf)
                    .join("BambuStudio")
                    .join("bambu-studio.exe"),
            );
        }
        if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
            candidates.push(
                PathBuf::from(pf86)
                    .join("Bambu Studio")
                    .join("bambu-studio.exe"),
            );
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(
                PathBuf::from(local)
                    .join("Programs")
                    .join("BambuStudio")
                    .join("bambu-studio.exe"),
            );
        }

        for exe in candidates {
            if exe.is_file() {
                let exe_str = exe.to_string_lossy();
                if try_spawn_with_paths(&exe_str, &[], &paths).is_ok() {
                    return Ok(());
                }
            }
        }

        for cmd in ["bambu-studio.exe", "bambu-studio"] {
            if try_spawn_with_paths(cmd, &[], &paths).is_ok() {
                return Ok(());
            }
        }

        // URL schemes are single-file only.
        if files.len() == 1 {
            let file_url = path_as_file_url(&files[0]);
            let scheme = format!("bambustudio://open?file={}", percent_encode_url(&file_url));
            if Command::new("cmd")
                .args(["/C", "start", "", &scheme])
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
            {
                return Ok(());
            }
        }

        return Err(err_msg.into());
    }

    #[cfg(target_os = "linux")]
    {
        for cmd in ["bambu-studio", "BambuStudio", "bambu-studio-stable"] {
            if try_spawn_with_paths(cmd, &[], &paths).is_ok() {
                return Ok(());
            }
        }

        let opt = Path::new("/opt/BambuStudio/bambu-studio");
        if opt.is_file() {
            let opt_str = opt.to_string_lossy();
            if try_spawn_with_paths(&opt_str, &[], &paths).is_ok() {
                return Ok(());
            }
        }

        if try_spawn_with_paths("flatpak", &["run", "com.bambulab.BambuStudio"], &paths).is_ok() {
            return Ok(());
        }

        // URL schemes are single-file only.
        if files.len() == 1 {
            let file_url = path_as_file_url(&files[0]);
            let scheme = format!("bambustudio://open?file={}", percent_encode_url(&file_url));
            if try_spawn("xdg-open", &[&scheme]).is_ok() {
                return Ok(());
            }
        }

        return Err(err_msg.into());
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = paths;
        Err("Opening Bambu Studio is not supported on this platform.".into())
    }
}

#[tauri::command]
fn open_in_bambu_studio(root: String, relative_paths: Vec<String>) -> Result<(), String> {
    let files = resolve_library_file_paths(&root, &relative_paths)?;
    launch_bambu_studio(&files)
}

fn launch_prusaslicer(files: &[PathBuf]) -> Result<(), String> {
    if files.is_empty() {
        return Err("No files selected".into());
    }
    let paths = path_strings(files);
    let err_msg = "PrusaSlicer not found. Tried common app names and install paths. Install from prusa3d.com or open the .stl manually once.";

    #[cfg(target_os = "macos")]
    {
        if open_status_ok_with_paths(&["-b", "com.prusa3d.slicer", "--"], &paths) {
            return Ok(());
        }
        if open_status_ok_with_paths(&["-a", "PrusaSlicer", "--"], &paths) {
            return Ok(());
        }
        let direct = "/Applications/PrusaSlicer.app/Contents/MacOS/PrusaSlicer";
        if Path::new(direct).exists() && try_spawn_with_paths(direct, &[], &paths).is_ok() {
            return Ok(());
        }
        return Err(err_msg.into());
    }

    #[cfg(target_os = "windows")]
    {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push(
                PathBuf::from(&pf)
                    .join("Prusa3D")
                    .join("PrusaSlicer")
                    .join("prusa-slicer.exe"),
            );
            candidates.push(
                PathBuf::from(&pf)
                    .join("PrusaSlicer")
                    .join("prusa-slicer.exe"),
            );
        }
        if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
            candidates.push(
                PathBuf::from(pf86)
                    .join("Prusa3D")
                    .join("PrusaSlicer")
                    .join("prusa-slicer.exe"),
            );
            candidates.push(
                PathBuf::from(pf86)
                    .join("PrusaSlicer")
                    .join("prusa-slicer.exe"),
            );
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(
                PathBuf::from(&local)
                    .join("Programs")
                    .join("Prusa3D")
                    .join("PrusaSlicer")
                    .join("prusa-slicer.exe"),
            );
            candidates.push(
                PathBuf::from(&local)
                    .join("Programs")
                    .join("PrusaSlicer")
                    .join("prusa-slicer.exe"),
            );
            candidates.push(
                PathBuf::from(local)
                    .join("PrusaSlicer")
                    .join("prusa-slicer.exe"),
            );
        }

        for exe in candidates {
            if exe.is_file() {
                let exe_str = exe.to_string_lossy();
                if try_spawn_with_paths(&exe_str, &[], &paths).is_ok() {
                    return Ok(());
                }
            }
        }

        for cmd in ["prusa-slicer.exe", "prusa-slicer"] {
            if try_spawn_with_paths(cmd, &[], &paths).is_ok() {
                return Ok(());
            }
        }

        return Err(err_msg.into());
    }

    #[cfg(target_os = "linux")]
    {
        for cmd in ["prusa-slicer", "PrusaSlicer"] {
            if try_spawn_with_paths(cmd, &[], &paths).is_ok() {
                return Ok(());
            }
        }

        let opt = Path::new("/usr/bin/prusa-slicer");
        if opt.is_file() {
            let opt_str = opt.to_string_lossy();
            if try_spawn_with_paths(&opt_str, &[], &paths).is_ok() {
                return Ok(());
            }
        }

        if try_spawn_with_paths("flatpak", &["run", "com.prusa3d.PrusaSlicer"], &paths).is_ok() {
            return Ok(());
        }

        return Err(err_msg.into());
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = paths;
        Err("Opening PrusaSlicer is not supported on this platform.".into())
    }
}

#[tauri::command]
fn open_in_prusaslicer(root: String, relative_paths: Vec<String>) -> Result<(), String> {
    let files = resolve_library_file_paths(&root, &relative_paths)?;
    launch_prusaslicer(&files)
}

#[tauri::command]
fn hash_stl_file(root: String, relative_path: String) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let file_path = canonical_stl_path(&root, &relative_path)?;
    let bytes = fs::read(&file_path).map_err(|e| e.to_string())?;
    let digest = Sha256::digest(&bytes);
    Ok(format!("{digest:x}"))
}

fn reveal_path_in_file_manager(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let path_str = path.to_string_lossy().into_owned();
        let mut cmd = Command::new("open");
        if path.is_file() {
            cmd.args(["-R", &path_str]);
        } else {
            cmd.arg(&path_str);
        }
        cmd.status().map_err(|e| e.to_string()).and_then(|s| {
            if s.success() {
                Ok(())
            } else {
                Err("Could not reveal in Finder".into())
            }
        })
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(format!("/select,{}", path.to_string_lossy()))
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    #[cfg(target_os = "linux")]
    {
        // Prefer revealing the parent folder; xdg-open on a file may launch a viewer.
        let target = if path.is_file() {
            path.parent().unwrap_or(path)
        } else {
            path
        };
        let target_str = target.to_string_lossy().into_owned();
        try_spawn("xdg-open", &[&target_str]).map_err(|_| "Could not open file manager".into())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = path;
        Err("Reveal in file manager is not supported on this platform.".into())
    }
}

#[tauri::command]
fn reveal_in_file_manager(root: String, relative_path: String) -> Result<(), String> {
    let file_path = canonical_stl_path(&root, &relative_path)?;
    reveal_path_in_file_manager(&file_path)
}

#[tauri::command]
fn reveal_folder_in_file_manager(root: String, relative_folder: String) -> Result<(), String> {
    let root_path = PathBuf::from(&root);
    if !root_path.is_dir() {
        return Err("Library folder not found".into());
    }
    let folder = if relative_folder.is_empty() {
        root_path.clone()
    } else {
        let candidate = root_path.join(&relative_folder);
        let canonical_root = root_path.canonicalize().map_err(|e| e.to_string())?;
        let canonical_folder = candidate.canonicalize().map_err(|e| e.to_string())?;
        if !canonical_folder.starts_with(&canonical_root) {
            return Err("Path traversal denied".into());
        }
        if !canonical_folder.is_dir() {
            return Err("Folder not found".into());
        }
        canonical_folder
    };
    reveal_path_in_file_manager(&folder)
}

#[tauri::command]
fn delete_stl_file(root: String, relative_path: String) -> Result<(), String> {
    let file_path = canonical_stl_path(&root, &relative_path)?;
    fs::remove_file(&file_path).map_err(|e| e.to_string())
}

// ── Trash ────────────────────────────────────────────────────────────────
// Deletes are reversible: files move to `<root>/.trash/<batch>/<relative path>`
// so the original folder structure and name can be restored verbatim. The
// library scanner and folder listing skip dotfolders, so trashed files never
// reappear as library content.

const TRASH_DIR_NAME: &str = ".trash";

fn trash_root(root: &Path) -> PathBuf {
    root.join(TRASH_DIR_NAME)
}

fn new_trash_batch_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    format!("{millis}")
}

fn is_safe_segment(value: &str) -> bool {
    !value.is_empty() && !value.contains('/') && !value.contains('\\') && value != ".." && value != "."
}

/// Relative path inside `.trash`, i.e. `<batch>/<original relative path>`.
fn trash_id_for(batch: &str, relative: &Path) -> String {
    format!("{batch}/{}", relative.to_string_lossy().replace('\\', "/"))
}

#[tauri::command]
fn trash_stl_file(
    root: String,
    relative_path: String,
    batch_id: Option<String>,
) -> Result<String, String> {
    let file_path = canonical_stl_path(&root, &relative_path)?;
    let canonical_root = PathBuf::from(&root)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let relative = file_path
        .strip_prefix(&canonical_root)
        .map_err(|_| "Invalid file path".to_string())?
        .to_path_buf();

    let batch = match batch_id {
        Some(id) if is_safe_segment(&id) => id,
        Some(_) => return Err("Invalid trash batch id".into()),
        None => new_trash_batch_id(),
    };

    let dest = trash_root(&canonical_root).join(&batch).join(&relative);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if dest.exists() {
        return Err("A file with that name is already in the trash".into());
    }

    fs::rename(&file_path, &dest).map_err(|e| e.to_string())?;
    Ok(trash_id_for(&batch, &relative))
}

fn split_trash_id(trash_id: &str) -> Result<(String, String), String> {
    let normalized = trash_id.replace('\\', "/");
    let (batch, relative) = normalized
        .split_once('/')
        .ok_or_else(|| "Invalid trash entry".to_string())?;
    if !is_safe_segment(batch) {
        return Err("Invalid trash entry".into());
    }
    let parts: Vec<&str> = relative.split('/').collect();
    if parts.is_empty() || parts.iter().any(|part| !is_safe_segment(part)) {
        return Err("Invalid trash entry".into());
    }
    Ok((batch.to_string(), relative.to_string()))
}

#[tauri::command]
fn restore_trashed_file(root: String, trash_id: String) -> Result<String, String> {
    let canonical_root = PathBuf::from(&root)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let (batch, relative) = split_trash_id(&trash_id)?;

    let src = trash_root(&canonical_root).join(&batch).join(&relative);
    if !src.is_file() {
        return Err("That file is no longer in the trash".into());
    }

    let dest = canonical_root.join(&relative);
    if !dest.starts_with(&canonical_root) {
        return Err("Path traversal denied".into());
    }
    if dest.exists() {
        return Err("A file with that name already exists in the library".into());
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    fs::rename(&src, &dest).map_err(|e| e.to_string())?;
    // Remove now-empty batch folders (deletion is usually one file per batch).
    if let Some(parent) = src.parent() {
        prune_empty_trash_dirs(parent, &trash_root(&canonical_root));
    }
    Ok(relative)
}

fn prune_empty_trash_dirs(mut dir: &Path, trash: &Path) {
    while dir.starts_with(trash) && dir != trash {
        if fs::remove_dir(dir).is_err() {
            return;
        }
        match dir.parent() {
            Some(parent) => dir = parent,
            None => return,
        }
    }
}

#[derive(Serialize)]
struct TrashEntry {
    trash_id: String,
    original_path: String,
    size: u64,
    deleted_ms: u64,
}

fn collect_trash_entries(trash: &Path, current: &Path, out: &mut Vec<TrashEntry>) -> Result<(), String> {
    let entries = fs::read_dir(current).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.is_dir() {
            collect_trash_entries(trash, &path, out)?;
            continue;
        }
        if !model_file::is_model_file(&path) {
            continue;
        }
        let trash_id = path
            .strip_prefix(trash)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        let (batch, original_path) = trash_id
            .split_once('/')
            .map(|(batch, rest)| (batch.to_string(), rest.to_string()))
            .unwrap_or_else(|| (String::new(), trash_id.clone()));
        let meta = entry.metadata().map_err(|e| e.to_string())?;
        out.push(TrashEntry {
            trash_id,
            original_path,
            size: meta.len(),
            // Batch ids are the deletion timestamp in millis.
            deleted_ms: batch.parse::<u64>().unwrap_or(0),
        });
    }
    Ok(())
}

#[tauri::command]
fn list_trashed_files(root: String) -> Result<Vec<TrashEntry>, String> {
    let trash = trash_root(&PathBuf::from(&root));
    if !trash.is_dir() {
        return Ok(Vec::new());
    }
    let mut entries = Vec::new();
    collect_trash_entries(&trash, &trash, &mut entries)?;
    entries.sort_by(|a, b| b.deleted_ms.cmp(&a.deleted_ms));
    Ok(entries)
}

#[tauri::command]
fn empty_trash(root: String) -> Result<u64, String> {
    let trash = trash_root(&PathBuf::from(&root));
    if !trash.is_dir() {
        return Ok(0);
    }
    let mut entries = Vec::new();
    collect_trash_entries(&trash, &trash, &mut entries)?;
    fs::remove_dir_all(&trash).map_err(|e| e.to_string())?;
    Ok(entries.len() as u64)
}

#[tauri::command]
fn move_stl_file(
    root: String,
    relative_path: String,
    dest_folder: String,
) -> Result<String, String> {
    let file_path = canonical_stl_path(&root, &relative_path)?;
    let file_name = file_path
        .file_name()
        .ok_or_else(|| "Invalid file name".to_string())?;

    let root_path = PathBuf::from(&root);
    let dest_dir = if dest_folder.is_empty() {
        root_path.clone()
    } else {
        root_path.join(&dest_folder)
    };

    let canonical_root = root_path.canonicalize().map_err(|e| e.to_string())?;
    let canonical_dest = canonicalize_allow_missing(&dest_dir);
    if !canonical_dest.starts_with(&canonical_root) {
        return Err("Destination outside library".into());
    }

    if !dest_dir.is_dir() {
        fs::create_dir_all(&dest_dir).map_err(|e| e.to_string())?;
    }

    let new_path = dest_dir.join(file_name);
    if new_path.exists() {
        return Err("A file with that name already exists in the destination".into());
    }

    fs::rename(&file_path, &new_path).map_err(|e| e.to_string())?;

    let new_rel = if dest_folder.is_empty() {
        file_name.to_string_lossy().into_owned()
    } else {
        format!("{}/{}", dest_folder, file_name.to_string_lossy())
    };
    Ok(new_rel)
}

fn validate_rename_name(new_name: &str) -> Result<String, String> {
    let name = new_name.trim();
    if name.is_empty() {
        return Err("File name is required".into());
    }
    if name == "." || name == ".." {
        return Err("Invalid file name".into());
    }
    if name.contains('/') || name.contains('\\') || name.contains("..") {
        return Err("File name must be a single path segment".into());
    }
    Ok(name.to_string())
}

fn resolve_rename_file_name(new_name: &str, original: &Path) -> Result<String, String> {
    let name = validate_rename_name(new_name)?;
    let candidate = Path::new(&name);
    if model_file::is_model_file(candidate) {
        return Ok(name);
    }
    if candidate.extension().is_some() {
        return Err("Name must use a .stl or .3mf extension".into());
    }
    match original.extension().and_then(|e| e.to_str()) {
        Some(ext) => Ok(format!("{name}.{ext}")),
        None => Ok(name),
    }
}

#[tauri::command]
fn rename_stl_file(
    root: String,
    relative_path: String,
    new_name: String,
) -> Result<String, String> {
    let file_path = canonical_stl_path(&root, &relative_path)?;
    let dest_name = resolve_rename_file_name(&new_name, &file_path)?;

    let dest_dir = file_path
        .parent()
        .ok_or_else(|| "Invalid file path".to_string())?;
    let new_path = dest_dir.join(&dest_name);

    let root_path = PathBuf::from(&root);
    let canonical_root = root_path.canonicalize().map_err(|e| e.to_string())?;
    if !new_path.starts_with(&canonical_root) {
        return Err("Path traversal denied".into());
    }

    let parent_rel = relative_parent(&relative_path);
    let new_rel = if parent_rel.is_empty() {
        dest_name.clone()
    } else {
        format!("{parent_rel}/{dest_name}")
    };

    if new_path.exists() {
        let same_file = file_path.canonicalize().ok() == new_path.canonicalize().ok();
        if !same_file {
            return Err("A file with that name already exists in the destination".into());
        }
        if file_path.file_name() == new_path.file_name() {
            return Ok(new_rel);
        }
    }

    fs::rename(&file_path, &new_path).map_err(|e| e.to_string())?;
    Ok(new_rel)
}

#[derive(Debug, Serialize)]
struct MovedFile {
    from: String,
    to: String,
}

#[derive(Debug, Serialize)]
struct MoveFileError {
    path: String,
    message: String,
}

#[derive(Debug, Serialize)]
struct CreateFolderWithItemsResult {
    moved: Vec<MovedFile>,
    errors: Vec<MoveFileError>,
}

fn relative_parent(relative_path: &str) -> String {
    match relative_path.rfind('/') {
        Some(i) => relative_path[..i].to_string(),
        None => String::new(),
    }
}

fn validate_folder_name(folder_name: &str) -> Result<String, String> {
    let name = folder_name.trim();
    if name.is_empty() {
        return Err("Folder name is required".into());
    }
    if name == "." || name == ".." {
        return Err("Invalid folder name".into());
    }
    if name.contains('/') || name.contains('\\') || name.contains("..") {
        return Err("Folder name must not contain path separators".into());
    }
    Ok(name.to_string())
}

#[tauri::command]
fn create_folder_with_items(
    root: String,
    relative_paths: Vec<String>,
    folder_name: String,
) -> Result<CreateFolderWithItemsResult, String> {
    if relative_paths.is_empty() {
        return Err("No files selected".into());
    }

    let name = validate_folder_name(&folder_name)?;
    let parent = relative_parent(&relative_paths[0]);
    for path in &relative_paths {
        if relative_parent(path) != parent {
            return Err("Selected files must share the same parent folder".into());
        }
    }

    let root_path = PathBuf::from(&root);
    let canonical_root = root_path.canonicalize().map_err(|e| e.to_string())?;

    let dest_folder = if parent.is_empty() {
        name.clone()
    } else {
        format!("{parent}/{name}")
    };
    let dest_dir = root_path.join(&dest_folder);

    let canonical_dest = canonicalize_allow_missing(&dest_dir);
    if !canonical_dest.starts_with(&canonical_root) {
        return Err("Destination outside library".into());
    }

    fs::create_dir_all(&dest_dir).map_err(|e| e.to_string())?;

    let mut moved = Vec::new();
    let mut errors = Vec::new();

    for relative_path in relative_paths {
        match move_stl_file(root.clone(), relative_path.clone(), dest_folder.clone()) {
            Ok(to) => moved.push(MovedFile {
                from: relative_path,
                to,
            }),
            Err(message) => errors.push(MoveFileError {
                path: relative_path,
                message,
            }),
        }
    }

    Ok(CreateFolderWithItemsResult { moved, errors })
}

fn collect_folders(current: &Path, root: &Path, folders: &mut Vec<String>) -> Result<(), String> {
    let entries = fs::read_dir(current).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        // Keep `.trash` (and other dotfolders) out of "Move to" targets.
        if is_hidden_entry(&entry) {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            folders.push(rel);
            collect_folders(&path, root, folders)?;
        }
    }
    Ok(())
}

#[tauri::command]
fn list_library_folders(root: String) -> Result<Vec<String>, String> {
    let root_path = PathBuf::from(&root);
    if !root_path.is_dir() {
        return Err("Path is not a directory".into());
    }

    let mut folders = Vec::new();
    collect_folders(&root_path, &root_path, &mut folders)?;
    folders.sort();
    folders.dedup();
    Ok(folders)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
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
            let paths = open_import::collect_model_args(&argv);
            push_pending_opens(&app, paths);
        }));
    }

    builder
        .setup(|app| {
            // Overlay title bar is macOS-only. Other platforms keep the custom frame.
            #[cfg(not(target_os = "macos"))]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_decorations(false);
            }
            let paths = open_import::collect_model_args(&std::env::args().collect::<Vec<_>>());
            push_pending_opens(&app.handle(), paths);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            scan_stl_folder,
            read_stl_file,
            read_preview_mesh,
            hash_stl_file,
            folder_exists,
            open_in_bambu_studio,
            open_in_prusaslicer,
            reveal_in_file_manager,
            reveal_folder_in_file_manager,
            delete_stl_file,
            trash_stl_file,
            restore_trashed_file,
            list_trashed_files,
            empty_trash,
            move_stl_file,
            rename_stl_file,
            create_folder_with_items,
            list_library_folders,
            start_folder_watch,
            stop_folder_watch,
            get_folder_watch_status,
            absolute_paths_for_drag,
            open_import::import_opened_stls,
            take_pending_open_paths,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| match event {
            // Fusion's Print Utility (and Finder Open With) deliver the file
            // through the macOS open-document event, not argv.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => {
                let paths = open_import::filter_model_paths(
                    urls.into_iter().filter_map(|url| url.to_file_path().ok()),
                );
                push_pending_opens(app_handle, paths);
            }
            _ => {}
        });
}

#[cfg(test)]
mod create_folder_with_items_tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_library(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("stl-lib-{label}-{nanos}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn creates_sibling_folder_and_moves_files() {
        let root = temp_library("move");
        let parts = root.join("Parts");
        fs::create_dir_all(&parts).unwrap();
        fs::write(parts.join("a.stl"), b"solid a").unwrap();
        fs::write(parts.join("b.stl"), b"solid b").unwrap();

        let result = create_folder_with_items(
            root.to_string_lossy().into_owned(),
            vec!["Parts/a.stl".into(), "Parts/b.stl".into()],
            "Grouped".into(),
        )
        .unwrap();

        assert!(result.errors.is_empty());
        assert_eq!(result.moved.len(), 2);
        assert_eq!(result.moved[0].from, "Parts/a.stl");
        assert_eq!(result.moved[0].to, "Parts/Grouped/a.stl");
        assert_eq!(result.moved[1].to, "Parts/Grouped/b.stl");
        assert!(root.join("Parts/Grouped/a.stl").is_file());
        assert!(root.join("Parts/Grouped/b.stl").is_file());
        assert!(!parts.join("a.stl").exists());
        assert!(!parts.join("b.stl").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_mixed_parent_folders() {
        let root = temp_library("mixed");
        fs::create_dir_all(root.join("A")).unwrap();
        fs::create_dir_all(root.join("B")).unwrap();
        fs::write(root.join("A/a.stl"), b"a").unwrap();
        fs::write(root.join("B/b.stl"), b"b").unwrap();

        let err = create_folder_with_items(
            root.to_string_lossy().into_owned(),
            vec!["A/a.stl".into(), "B/b.stl".into()],
            "Grouped".into(),
        )
        .unwrap_err();

        assert!(err.contains("same parent"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn creates_folder_at_library_root_for_root_files() {
        let root = temp_library("rootfiles");
        fs::write(root.join("solo.stl"), b"solo").unwrap();

        let result = create_folder_with_items(
            root.to_string_lossy().into_owned(),
            vec!["solo.stl".into()],
            "Inbox".into(),
        )
        .unwrap();

        assert!(result.errors.is_empty());
        assert_eq!(result.moved[0].to, "Inbox/solo.stl");
        assert!(root.join("Inbox/solo.stl").is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_invalid_folder_names() {
        let root = temp_library("badname");
        fs::write(root.join("solo.stl"), b"solo").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        assert!(
            create_folder_with_items(root_s.clone(), vec!["solo.stl".into()], "  ".into()).is_err()
        );
        assert!(
            create_folder_with_items(root_s.clone(), vec!["solo.stl".into()], "a/b".into())
                .is_err()
        );
        assert!(create_folder_with_items(root_s, vec!["solo.stl".into()], "..".into()).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn merges_into_existing_destination_folder() {
        let root = temp_library("merge");
        let parts = root.join("Parts");
        fs::create_dir_all(parts.join("Grouped")).unwrap();
        fs::write(parts.join("a.stl"), b"a").unwrap();
        fs::write(parts.join("Grouped/existing.stl"), b"keep").unwrap();

        let result = create_folder_with_items(
            root.to_string_lossy().into_owned(),
            vec!["Parts/a.stl".into()],
            "Grouped".into(),
        )
        .unwrap();

        assert!(result.errors.is_empty());
        assert_eq!(result.moved[0].to, "Parts/Grouped/a.stl");
        assert!(root.join("Parts/Grouped/a.stl").is_file());
        assert!(root.join("Parts/Grouped/existing.stl").is_file());
        let _ = fs::remove_dir_all(&root);
    }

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

    #[test]
    fn resolve_library_file_paths_omits_invalid_keeps_valid() {
        let root = temp_library("resolve-omit");
        fs::write(root.join("ok.stl"), b"ok").unwrap();

        let paths = resolve_library_file_paths(
            &root.to_string_lossy(),
            &[
                "ok.stl".into(),
                "missing.stl".into(),
                "../escape.stl".into(),
            ],
        )
        .unwrap();

        assert_eq!(paths.len(), 1);
        assert!(paths[0].ends_with("ok.stl"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_library_file_paths_rejects_when_all_invalid() {
        let root = temp_library("resolve-all-bad");
        let err = resolve_library_file_paths(&root.to_string_lossy(), &["missing.stl".into()])
            .unwrap_err();
        assert!(err.to_lowercase().contains("no"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn path_args_from_files_preserves_order() {
        let files = vec![PathBuf::from("/tmp/a.stl"), PathBuf::from("/tmp/b.stl")];
        let args = path_strings(&files);
        assert_eq!(
            args,
            vec!["/tmp/a.stl".to_string(), "/tmp/b.stl".to_string()]
        );
    }

    #[test]
    fn absolute_paths_for_drag_returns_strings() {
        let root = temp_library("drag-paths");
        fs::write(root.join("a.stl"), b"a").unwrap();
        let paths =
            absolute_paths_for_drag(root.to_string_lossy().into_owned(), vec!["a.stl".into()])
                .unwrap();
        assert_eq!(paths.len(), 1);
        assert!(PathBuf::from(&paths[0]).is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn open_in_bambu_studio_errors_when_root_missing() {
        let err =
            open_in_bambu_studio("/no/such/library".into(), vec!["a.stl".into()]).unwrap_err();
        assert!(!err.is_empty());
    }

    #[test]
    fn open_in_prusaslicer_errors_when_root_missing() {
        let err = open_in_prusaslicer("/no/such/library".into(), vec!["a.stl".into()]).unwrap_err();
        assert!(!err.is_empty());
    }

    #[test]
    fn open_in_prusaslicer_rejects_empty_selection() {
        let root = temp_library("prusa-empty");
        let err = open_in_prusaslicer(root.to_string_lossy().into_owned(), vec![]).unwrap_err();
        assert!(err.to_lowercase().contains("no"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scan_stl_folder_lists_stl_and_3mf() {
        let root = temp_library("scan-mixed");
        fs::write(root.join("a.stl"), b"a").unwrap();
        fs::create_dir_all(root.join("Parts")).unwrap();
        fs::write(root.join("Parts/b.3mf"), b"b").unwrap();
        fs::write(root.join("notes.txt"), b"nope").unwrap();

        let files = scan_stl_folder(root.to_string_lossy().into_owned()).unwrap();
        let mut ids: Vec<_> = files.iter().map(|f| f.id.clone()).collect();
        ids.sort();
        assert_eq!(ids, vec!["Parts/b.3mf".to_string(), "a.stl".to_string()]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn move_and_delete_3mf_like_stl() {
        let root = temp_library("move-3mf");
        fs::write(root.join("model.3mf"), b"archive").unwrap();
        fs::create_dir_all(root.join("Parts")).unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let moved = move_stl_file(root_s.clone(), "model.3mf".into(), "Parts".into()).unwrap();
        assert_eq!(moved, "Parts/model.3mf");
        assert!(root.join("Parts/model.3mf").is_file());
        assert!(!root.join("model.3mf").exists());

        delete_stl_file(root_s, "Parts/model.3mf".into()).unwrap();
        assert!(!root.join("Parts/model.3mf").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_preview_mesh_returns_stl_bytes() {
        let root = temp_library("preview-stl");
        fs::write(root.join("part.stl"), b"solid part").unwrap();
        let bytes = read_preview_mesh(root.to_string_lossy().into_owned(), "part.stl".into(), None)
            .unwrap();
        assert_eq!(bytes, b"solid part");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_library_file_paths_accepts_3mf() {
        let root = temp_library("resolve-3mf");
        fs::write(root.join("model.3mf"), b"archive").unwrap();
        let paths =
            resolve_library_file_paths(&root.to_string_lossy(), &["model.3mf".into()]).unwrap();
        assert_eq!(paths.len(), 1);
        assert!(paths[0].ends_with("model.3mf"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_stl_file_in_nested_folder() {
        let root = temp_library("rename-nested");
        let parts = root.join("Parts");
        fs::create_dir_all(&parts).unwrap();
        fs::write(parts.join("a.stl"), b"solid a").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let renamed = rename_stl_file(root_s, "Parts/a.stl".into(), "bracket".into()).unwrap();
        assert_eq!(renamed, "Parts/bracket.stl");
        assert!(root.join("Parts/bracket.stl").is_file());
        assert!(!parts.join("a.stl").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_stl_file_rejects_existing_name() {
        let root = temp_library("rename-clash");
        fs::write(root.join("a.stl"), b"a").unwrap();
        fs::write(root.join("b.stl"), b"b").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let err = rename_stl_file(root_s, "a.stl".into(), "b.stl".into()).unwrap_err();
        assert!(err.contains("already exists"));
        assert!(root.join("a.stl").is_file());
        assert!(root.join("b.stl").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_stl_file_rejects_path_traversal_name() {
        let root = temp_library("rename-escape");
        fs::write(root.join("a.stl"), b"a").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let err = rename_stl_file(root_s, "a.stl".into(), "../evil.stl".into()).unwrap_err();
        assert!(
            err.to_lowercase().contains("segment")
                || err.to_lowercase().contains("invalid")
                || err.to_lowercase().contains("traversal")
        );
        assert!(root.join("a.stl").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_stl_file_rejects_non_model_extension() {
        let root = temp_library("rename-ext");
        fs::write(root.join("a.stl"), b"a").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let err = rename_stl_file(root_s, "a.stl".into(), "notes.txt".into()).unwrap_err();
        assert!(err.to_lowercase().contains("extension"));
        assert!(root.join("a.stl").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_3mf_preserves_extension_when_omitted() {
        let root = temp_library("rename-3mf");
        fs::create_dir_all(root.join("Parts")).unwrap();
        fs::write(root.join("Parts/model.3mf"), b"archive").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let renamed = rename_stl_file(root_s, "Parts/model.3mf".into(), "other".into()).unwrap();
        assert_eq!(renamed, "Parts/other.3mf");
        assert!(root.join("Parts/other.3mf").is_file());
        assert!(!root.join("Parts/model.3mf").exists());

        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod trash_tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_library(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("stl-lib-trash-{label}-{nanos}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn trash_hides_file_from_scan_and_folder_listing() {
        let root = temp_library("hidden");
        fs::create_dir_all(root.join("Parts")).unwrap();
        fs::write(root.join("Parts/a.stl"), b"solid a").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let id = trash_stl_file(root_s.clone(), "Parts/a.stl".into(), Some("1000".into())).unwrap();
        assert_eq!(id, "1000/Parts/a.stl");
        assert!(!root.join("Parts/a.stl").exists());
        assert!(root.join(".trash/1000/Parts/a.stl").is_file());

        let scanned = scan_stl_folder(root_s.clone()).unwrap();
        assert!(scanned.is_empty(), "trashed files must not appear in the library");

        let folders = list_library_folders(root_s).unwrap();
        assert!(!folders.iter().any(|f| f.contains(".trash")));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn restore_returns_file_to_original_path() {
        let root = temp_library("restore");
        fs::create_dir_all(root.join("Parts")).unwrap();
        fs::write(root.join("Parts/a.stl"), b"solid a").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let id = trash_stl_file(root_s.clone(), "Parts/a.stl".into(), Some("1000".into())).unwrap();
        let restored = restore_trashed_file(root_s.clone(), id).unwrap();

        assert_eq!(restored, "Parts/a.stl");
        assert_eq!(fs::read(root.join("Parts/a.stl")).unwrap(), b"solid a");
        assert!(!root.join(".trash/1000").exists(), "empty batch dir is cleaned up");
        assert_eq!(scan_stl_folder(root_s).unwrap().len(), 1);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn restore_refuses_to_overwrite_an_existing_file() {
        let root = temp_library("clobber");
        fs::write(root.join("a.stl"), b"old").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let id = trash_stl_file(root_s.clone(), "a.stl".into(), Some("1000".into())).unwrap();
        fs::write(root.join("a.stl"), b"new").unwrap();

        let err = restore_trashed_file(root_s, id).unwrap_err();
        assert!(err.contains("already exists"));
        assert_eq!(fs::read(root.join("a.stl")).unwrap(), b"new");
        assert!(root.join(".trash/1000/a.stl").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn trash_groups_a_batch_and_lists_newest_first() {
        let root = temp_library("batch");
        fs::write(root.join("a.stl"), b"a").unwrap();
        fs::write(root.join("b.stl"), b"b").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        trash_stl_file(root_s.clone(), "a.stl".into(), Some("1000".into())).unwrap();
        trash_stl_file(root_s.clone(), "b.stl".into(), Some("2000".into())).unwrap();

        let entries = list_trashed_files(root_s.clone()).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].deleted_ms, 2000);
        assert_eq!(entries[0].original_path, "b.stl");
        assert_eq!(entries[1].original_path, "a.stl");

        let removed = empty_trash(root_s.clone()).unwrap();
        assert_eq!(removed, 2);
        assert!(!root.join(".trash").exists());
        assert!(list_trashed_files(root_s).unwrap().is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn restore_rejects_path_traversal() {
        let root = temp_library("traversal");
        fs::write(root.join("a.stl"), b"a").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let err = restore_trashed_file(root_s.clone(), "../evil.stl".into()).unwrap_err();
        assert!(err.to_lowercase().contains("invalid"));

        let err = restore_trashed_file(root_s, "1000/../../evil.stl".into()).unwrap_err();
        assert!(err.to_lowercase().contains("invalid"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn trashed_file_cannot_be_treated_as_library_file() {
        let root = temp_library("guard");
        fs::write(root.join("a.stl"), b"a").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let id = trash_stl_file(root_s.clone(), "a.stl".into(), Some("1000".into())).unwrap();
        // `id` is relative to the trash root; as a library path it is `.trash/<id>`.
        let err = canonical_stl_path(&root_s, &format!(".trash/{id}")).unwrap_err();
        assert!(err.to_lowercase().contains("trash"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn trash_rejects_batch_id_with_path_separator() {        let root = temp_library("batch-id");
        fs::write(root.join("a.stl"), b"a").unwrap();
        let root_s = root.to_string_lossy().into_owned();

        let err = trash_stl_file(root_s, "a.stl".into(), Some("../1000".into())).unwrap_err();
        assert!(err.to_lowercase().contains("invalid"));
        assert!(root.join("a.stl").is_file());

        let _ = fs::remove_dir_all(&root);
    }
}

