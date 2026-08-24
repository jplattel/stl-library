mod convert_3mf;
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

fn scan_dir(root: &Path, prefix: &str, results: &mut Vec<StlFile>) -> Result<(), String> {
    let entries = fs::read_dir(root).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            let sub_prefix = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            scan_dir(&path, &sub_prefix, results)?;
        } else if name.to_lowercase().ends_with(".stl") {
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
    let root_path = PathBuf::from(&root);
    let file_path = root_path.join(&relative_path);

    let canonical_root = root_path.canonicalize().map_err(|e| e.to_string())?;
    let canonical_file = file_path.canonicalize().map_err(|e| e.to_string())?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err("Path traversal denied".into());
    }

    fs::read(&file_path).map_err(|e| e.to_string())
}

#[tauri::command]
fn folder_exists(path: String) -> bool {
    Path::new(&path).is_dir()
}

fn canonical_stl_path(root: &str, relative_path: &str) -> Result<PathBuf, String> {
    let root_path = PathBuf::from(root);
    let file_path = root_path.join(relative_path);

    let canonical_root = root_path.canonicalize().map_err(|e| e.to_string())?;
    let canonical_file = file_path.canonicalize().map_err(|e| e.to_string())?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err("Path traversal denied".into());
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
    Ok(path_strings(&resolve_library_file_paths(&root, &relative_paths)?))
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
    let abs = file
        .canonicalize()
        .unwrap_or_else(|_| file.to_path_buf());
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
            candidates.push(PathBuf::from(&pf).join("Bambu Studio").join("bambu-studio.exe"));
            candidates.push(PathBuf::from(&pf).join("BambuStudio").join("bambu-studio.exe"));
        }
        if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
            candidates.push(PathBuf::from(pf86).join("Bambu Studio").join("bambu-studio.exe"));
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
            let scheme = format!(
                "bambustudio://open?file={}",
                percent_encode_url(&file_url)
            );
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

        if try_spawn_with_paths("flatpak", &["run", "com.bambulab.BambuStudio"], &paths).is_ok()
        {
            return Ok(());
        }

        // URL schemes are single-file only.
        if files.len() == 1 {
            let file_url = path_as_file_url(&files[0]);
            let scheme = format!(
                "bambustudio://open?file={}",
                percent_encode_url(&file_url)
            );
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
        cmd.status()
            .map_err(|e| e.to_string())
            .and_then(|s| {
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
        let canonical_root = root_path
            .canonicalize()
            .map_err(|e| e.to_string())?;
        let canonical_folder = candidate
            .canonicalize()
            .map_err(|e| e.to_string())?;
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

#[tauri::command]
fn move_stl_file(root: String, relative_path: String, dest_folder: String) -> Result<String, String> {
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
    let canonical_dest = dest_dir.canonicalize().unwrap_or_else(|_| dest_dir.clone());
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

    let canonical_dest = dest_dir.canonicalize().unwrap_or_else(|_| dest_dir.clone());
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
            let paths = open_import::collect_stl_args(&argv);
            push_pending_opens(&app, paths);
        }));
    }

    builder
        .setup(|app| {
            let paths = open_import::collect_stl_args(&std::env::args().collect::<Vec<_>>());
            push_pending_opens(&app.handle(), paths);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            scan_stl_folder,
            read_stl_file,
            hash_stl_file,
            folder_exists,
            open_in_bambu_studio,
            open_in_prusaslicer,
            reveal_in_file_manager,
            reveal_folder_in_file_manager,
            delete_stl_file,
            move_stl_file,
            create_folder_with_items,
            list_library_folders,
            start_folder_watch,
            stop_folder_watch,
            get_folder_watch_status,
            absolute_paths_for_drag,
            open_import::import_opened_stls,
            take_pending_open_paths,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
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

        assert!(create_folder_with_items(root_s.clone(), vec!["solo.stl".into()], "  ".into()).is_err());
        assert!(create_folder_with_items(root_s.clone(), vec!["solo.stl".into()], "a/b".into()).is_err());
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
        let err = resolve_library_file_paths(
            &root.to_string_lossy(),
            &["missing.stl".into()],
        )
        .unwrap_err();
        assert!(err.to_lowercase().contains("no"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn path_args_from_files_preserves_order() {
        let files = vec![
            PathBuf::from("/tmp/a.stl"),
            PathBuf::from("/tmp/b.stl"),
        ];
        let args = path_strings(&files);
        assert_eq!(args, vec!["/tmp/a.stl".to_string(), "/tmp/b.stl".to_string()]);
    }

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

    #[test]
    fn open_in_bambu_studio_errors_when_root_missing() {
        let err = open_in_bambu_studio(
            "/no/such/library".into(),
            vec!["a.stl".into()],
        )
        .unwrap_err();
        assert!(!err.is_empty());
    }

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
}
