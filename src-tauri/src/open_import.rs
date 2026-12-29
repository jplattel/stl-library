use crate::model_file::is_model_file;
use crate::watch::unique_dest;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Resolve symlinks in the path so `/var/...` and `/private/var/...` dedupe,
/// even after the file itself has already been moved away.
pub fn normalize_open_path(path: PathBuf) -> PathBuf {
    if let Ok(canon) = path.canonicalize() {
        return canon;
    }
    let mut missing = Vec::new();
    let mut cursor = path;
    loop {
        let Some(parent) = cursor.parent() else {
            return cursor;
        };
        if parent.as_os_str().is_empty() || parent == cursor {
            return cursor;
        }
        let Some(name) = cursor.file_name() else {
            return cursor;
        };
        missing.push(name.to_os_string());
        if let Ok(canon_parent) = parent.canonicalize() {
            let mut resolved = canon_parent;
            for part in missing.iter().rev() {
                resolved.push(part);
            }
            return resolved;
        }
        cursor = parent.to_path_buf();
    }
}

/// How long a file must stay unchanged before we treat it as fully written.
/// Downloads, unzips and Fusion temp copies touch the file continuously, so a
/// short quiet window is a good signal that the writer is done.
pub(crate) const SETTLE_QUIET: Duration = Duration::from_millis(1500);
/// Upper bound on how long an import waits for the writer to finish.
pub(crate) const SETTLE_TIMEOUT: Duration = Duration::from_secs(60);
/// How often the size/mtime is re-checked while waiting.
const SETTLE_POLL: Duration = Duration::from_millis(120);

/// Block until `src` exists and looks finished: nonzero size and neither its
/// size nor its modification time changed for [`SETTLE_QUIET`].
/// Returns `false` when the file never showed up (or stayed empty) within
/// [`SETTLE_TIMEOUT`].
pub(crate) fn wait_until_file_settled(src: &Path) -> bool {
    wait_until_file_settled_within(src, SETTLE_QUIET, SETTLE_TIMEOUT)
}

fn wait_until_file_settled_within(src: &Path, quiet: Duration, timeout: Duration) -> bool {
    let started = Instant::now();
    let mut signature: Option<(u64, Option<SystemTime>)> = None;
    let mut stable_for = Duration::ZERO;

    loop {
        let current = fs::metadata(src)
            .ok()
            .filter(|meta| meta.is_file())
            .map(|meta| (meta.len(), meta.modified().ok()));

        let ready = match current {
            Some((len, modified)) if len > 0 => {
                if signature == Some((len, modified)) {
                    stable_for += SETTLE_POLL;
                } else {
                    signature = Some((len, modified));
                    // A file that has not been touched for longer than the quiet
                    // window is already finished — import it without waiting.
                    stable_for = modified
                        .and_then(|time| SystemTime::now().duration_since(time).ok())
                        .filter(|age| *age >= quiet)
                        .unwrap_or(Duration::ZERO);
                }
                stable_for >= quiet
            }
            _ => {
                // Missing or still empty: nothing to import yet.
                signature = None;
                stable_for = Duration::ZERO;
                false
            }
        };

        if ready {
            return true;
        }
        if started.elapsed() >= timeout {
            // Still changing after the timeout: import what we have (a slow
            // network copy can legitimately outlast it), but never treat an
            // empty file as a finished model.
            return fs::metadata(src)
                .map(|meta| meta.is_file() && meta.len() > 0)
                .unwrap_or(false);
        }
        thread::sleep(SETTLE_POLL);
    }
}

fn is_inside_library(src: &Path, library: &Path) -> bool {
    let Ok(src_canon) = src.canonicalize() else {
        return false;
    };
    let Ok(lib_canon) = library.canonicalize() else {
        return false;
    };
    src_canon.starts_with(&lib_canon)
}

fn relative_name(dest: &Path) -> Result<String, String> {
    dest.file_name()
        .map(|n| n.to_string_lossy().replace('\\', "/"))
        .ok_or_else(|| "Invalid destination".into())
}

/// Move `src` onto `dest`. Falls back to copy + delete when the paths are on different volumes.
fn relocate_file(src: &Path, dest: &Path) -> Result<(), String> {
    let mut last_err = String::from("Move failed");
    for attempt in 0..6 {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(120 * attempt as u64));
        }
        if !src.is_file() {
            last_err = "Source is not a file".into();
            continue;
        }
        match fs::rename(src, dest) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == ErrorKind::CrossesDevices => {
                fs::copy(src, dest).map_err(|e| e.to_string())?;
                fs::remove_file(src).map_err(|e| e.to_string())?;
                return Ok(());
            }
            Err(err) => last_err = err.to_string(),
        }
    }
    Err(last_err)
}

/// Place a model file (.stl / .3mf) in the library root.
/// `move_source` removes the original (Fusion / Open With). Otherwise the source stays.
/// `Ok(None)` means the file is already inside the library.
fn place_model_in_library_root(
    src: &Path,
    library: &Path,
    move_source: bool,
) -> Result<Option<String>, String> {
    if !is_model_file(src) {
        return Err("Not a model file".into());
    }
    if !library.is_dir() {
        return Err("Library path is not a directory".into());
    }
    if is_inside_library(src, library) {
        return Ok(None);
    }
    if !wait_until_file_settled(src) {
        return Err("File is still being written — try importing it again in a moment".into());
    }
    let name = src
        .file_name()
        .ok_or_else(|| "Invalid file name".to_string())?
        .to_string_lossy()
        .into_owned();
    let dest = unique_dest(library, &name);
    if move_source {
        relocate_file(src, &dest)?;
    } else {
        fs::copy(src, &dest).map_err(|e| e.to_string())?;
    }
    // rename/copy keep the source timestamps. Newest-first sorts by creation
    // time, so an import has to become "now" or a Fusion temp file stays buried.
    let _ = stamp_imported_file(&dest);
    relative_name(&dest).map(Some)
}

/// Mark a file as just added to the library. On macOS this updates the birth
/// time (what the app sorts as "newest"); modification time is updated everywhere.
pub(crate) fn stamp_imported_file(path: &Path) -> Result<(), String> {
    set_file_times(path, SystemTime::now())
}

fn set_file_times(path: &Path, time: SystemTime) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    set_birth_time(path, time)?;
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    file.set_modified(time).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn set_birth_time(path: &Path, time: SystemTime) -> Result<(), String> {
    use std::os::unix::ffi::OsStrExt;

    #[repr(C)]
    struct AttrList {
        bitmapcount: u16,
        reserved: u16,
        commonattr: u32,
        volattr: u32,
        dirattr: u32,
        fileattr: u32,
        forkattr: u32,
    }

    #[repr(C)]
    struct TimeSpec {
        tv_sec: i64,
        tv_nsec: i64,
    }

    extern "C" {
        fn setattrlist(
            path: *const i8,
            attr_list: *mut AttrList,
            attr_buf: *mut std::ffi::c_void,
            attr_buf_size: usize,
            options: u32,
        ) -> i32;
    }

    let duration = time.duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?;
    let mut spec = TimeSpec {
        tv_sec: duration.as_secs() as i64,
        tv_nsec: i64::from(duration.subsec_nanos()),
    };
    let mut attr = AttrList {
        bitmapcount: 5,
        reserved: 0,
        commonattr: 0x0000_0200, // ATTR_CMN_CRTIME
        volattr: 0,
        dirattr: 0,
        fileattr: 0,
        forkattr: 0,
    };
    let mut bytes = path.as_os_str().as_bytes().to_vec();
    bytes.push(0);

    let rc = unsafe {
        setattrlist(
            bytes.as_ptr() as *const i8,
            &mut attr,
            &mut spec as *mut TimeSpec as *mut std::ffi::c_void,
            std::mem::size_of::<TimeSpec>(),
            0,
        )
    };
    if rc != 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

/// Copy a model file (.stl / .3mf) into the library root with collision-safe rename.
/// Does not delete or move `src`. Returns library-relative path (forward slashes).
pub fn copy_model_to_library_root(src: &Path, library: &Path) -> Result<String, String> {
    place_model_in_library_root(src, library, false)?
        .ok_or_else(|| "Already in library".to_string())
}

/// Move a model file into the library root. The source path is removed on success.
/// `Ok(None)` means the file is already inside the library.
pub fn move_model_to_library_root(src: &Path, library: &Path) -> Result<Option<String>, String> {
    place_model_in_library_root(src, library, true)
}

pub fn filter_model_paths(paths: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
    paths.into_iter().filter(|p| is_model_file(p)).collect()
}

pub fn copy_stl_to_library_root(src: &Path, library: &Path) -> Result<String, String> {
    copy_model_to_library_root(src, library)
}

pub fn filter_stl_paths(paths: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
    filter_model_paths(paths)
}

#[derive(Debug, PartialEq, Eq)]
pub struct OpenImportItem {
    pub source_name: String,
    pub imported_relative: Option<String>,
    pub error: Option<String>,
}

pub fn import_paths_to_library(
    paths: &[PathBuf],
    library: &Path,
    move_source: bool,
) -> Vec<OpenImportItem> {
    let mut items = Vec::new();
    for src in paths {
        let source_name = src
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| src.display().to_string());
        match place_model_in_library_root(src, library, move_source) {
            Ok(Some(imported_relative)) => items.push(OpenImportItem {
                source_name,
                imported_relative: Some(imported_relative),
                error: None,
            }),
            Ok(None) => {}
            Err(error) => items.push(OpenImportItem {
                source_name,
                imported_relative: None,
                error: Some(error),
            }),
        }
    }
    items
}

#[tauri::command]
pub fn import_opened_stls(
    app: tauri::AppHandle,
    paths: Vec<String>,
    library: String,
    move_source: Option<bool>,
) -> Result<Vec<String>, String> {
    use tauri::Emitter;
    let library = PathBuf::from(library);
    if !library.is_dir() {
        return Err("Library path is not a directory".into());
    }
    let move_source = move_source.unwrap_or(true);
    let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let models = filter_model_paths(path_bufs);
    let mut imported = Vec::new();
    for item in import_paths_to_library(&models, &library, move_source) {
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

pub fn collect_model_args(args: &[String]) -> Vec<PathBuf> {
    filter_model_paths(
        args.iter()
            .skip(1) // argv0
            .filter(|a| !a.starts_with('-'))
            .map(PathBuf::from),
    )
}

pub fn collect_stl_args(args: &[String]) -> Vec<PathBuf> {
    collect_model_args(args)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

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

    #[test]
    fn collect_model_args_keeps_3mf_and_skips_flags() {
        let args = vec![
            "/Applications/STL Library.app/Contents/MacOS/stl-library".into(),
            "--some-flag".into(),
            "/Users/me/Downloads/part.stl".into(),
            "/Users/me/Downloads/plate.3mf".into(),
            "/Users/me/Downloads/PLATE.3MF".into(),
            "/Users/me/Notes.txt".into(),
        ];
        assert_eq!(
            collect_model_args(&args),
            vec![
                PathBuf::from("/Users/me/Downloads/part.stl"),
                PathBuf::from("/Users/me/Downloads/plate.3mf"),
                PathBuf::from("/Users/me/Downloads/PLATE.3MF"),
            ]
        );
        assert_eq!(collect_stl_args(&args), collect_model_args(&args));
    }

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
    fn copies_3mf_into_library_root_and_leaves_source() {
        let library = temp_dir("lib3mf");
        let src_dir = temp_dir("src3mf");
        let src = src_dir.join("plate.3mf");
        fs::write(&src, b"pk-archive").unwrap();

        let rel = copy_model_to_library_root(&src, &library).unwrap();
        assert_eq!(rel, "plate.3mf");
        assert_eq!(fs::read(library.join("plate.3mf")).unwrap(), b"pk-archive");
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
    fn rejects_txt_as_non_model() {
        let library = temp_dir("nontxt");
        let src_dir = temp_dir("src-txt");
        let src = src_dir.join("notes.txt");
        fs::write(&src, b"nope").unwrap();
        let err = copy_model_to_library_root(&src, &library).unwrap_err();
        assert!(err.to_lowercase().contains("model"));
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

    #[test]
    fn filter_keeps_3mf_paths() {
        let paths = filter_model_paths(vec![
            PathBuf::from("/tmp/a.stl"),
            PathBuf::from("/tmp/b.3mf"),
            PathBuf::from("/tmp/c.3MF"),
            PathBuf::from("/tmp/d.txt"),
        ]);
        assert_eq!(
            paths,
            vec![
                PathBuf::from("/tmp/a.stl"),
                PathBuf::from("/tmp/b.3mf"),
                PathBuf::from("/tmp/c.3MF"),
            ]
        );
    }

    #[test]
    fn import_paths_reports_success_and_failure() {
        let library = temp_dir("batch");
        let src_dir = temp_dir("batchsrc");
        let ok = src_dir.join("ok.stl");
        let bad = src_dir.join("bad.txt");
        fs::write(&ok, b"ok").unwrap();
        fs::write(&bad, b"x").unwrap();

        let results = import_paths_to_library(&[ok.clone(), bad.clone()], &library, false);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].imported_relative.as_deref(), Some("ok.stl"));
        assert!(results[1].error.is_some());
        assert!(ok.is_file());
        let _ = fs::remove_dir_all(&library);
        let _ = fs::remove_dir_all(&src_dir);
    }

    #[test]
    fn stamp_imported_file_makes_an_old_file_current() {
        let dir = temp_dir("stamp");
        let path = dir.join("old.stl");
        fs::write(&path, b"solid").unwrap();
        let old = UNIX_EPOCH + Duration::from_secs(1_500_000_000);
        set_file_times(&path, old).unwrap();

        stamp_imported_file(&path).unwrap();

        let meta = fs::metadata(&path).unwrap();
        let modified = meta.modified().unwrap();
        assert!(modified > old);
        assert!(
            SystemTime::now()
                .duration_since(modified)
                .unwrap()
                .as_secs()
                < 30
        );
        #[cfg(target_os = "macos")]
        {
            let created = meta.created().unwrap();
            assert!(
                created > old,
                "newest sort uses creation time, so an import must update it"
            );
            assert!(SystemTime::now().duration_since(created).unwrap().as_secs() < 30);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn moves_into_library_root_and_removes_source() {
        let library = temp_dir("movelib");
        let src_dir = temp_dir("movesrc");
        let src = src_dir.join("bracket.stl");
        fs::write(&src, b"solid bracket").unwrap();

        let rel = move_model_to_library_root(&src, &library).unwrap();
        assert_eq!(rel.as_deref(), Some("bracket.stl"));
        assert_eq!(
            fs::read(library.join("bracket.stl")).unwrap(),
            b"solid bracket"
        );
        assert!(!src.exists(), "opened file should be moved, not copied");
        let _ = fs::remove_dir_all(&library);
        let _ = fs::remove_dir_all(&src_dir);
    }

    #[test]
    fn move_renames_on_clash_and_removes_source() {
        let library = temp_dir("moveclash");
        let src_dir = temp_dir("moveclashsrc");
        fs::write(library.join("model.stl"), b"existing").unwrap();
        let src = src_dir.join("model.stl");
        fs::write(&src, b"incoming").unwrap();

        let rel = move_model_to_library_root(&src, &library).unwrap();
        assert_eq!(rel.as_deref(), Some("model (1).stl"));
        assert_eq!(fs::read(library.join("model.stl")).unwrap(), b"existing");
        assert_eq!(
            fs::read(library.join("model (1).stl")).unwrap(),
            b"incoming"
        );
        assert!(!src.exists());
        let _ = fs::remove_dir_all(&library);
        let _ = fs::remove_dir_all(&src_dir);
    }

    #[test]
    fn normalize_open_path_resolves_parent_after_file_is_gone() {
        let dir = temp_dir("norm");
        let missing = dir.join("gone.stl");
        let normalized = normalize_open_path(missing);
        let expected = dir.canonicalize().unwrap().join("gone.stl");
        assert_eq!(normalized, expected);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn move_leaves_file_already_in_library() {
        let library = temp_dir("already");
        let nested = library.join("parts");
        fs::create_dir_all(&nested).unwrap();
        let src = nested.join("kept.stl");
        fs::write(&src, b"stay").unwrap();

        let results = import_paths_to_library(&[src.clone()], &library, true);
        assert!(results.is_empty());
        assert_eq!(fs::read(&src).unwrap(), b"stay");
        assert!(!library.join("kept.stl").exists());
        let _ = fs::remove_dir_all(&library);
    }

    #[test]
    fn settled_file_with_an_old_timestamp_imports_without_delay() {
        let dir = temp_dir("settle-old");
        let path = dir.join("old.stl");
        fs::write(&path, b"solid old").unwrap();
        set_file_times(&path, UNIX_EPOCH + Duration::from_secs(1_500_000_000)).unwrap();

        let started = Instant::now();
        assert!(wait_until_file_settled(&path));
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "a quiet file should not be delayed"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn waits_until_a_growing_file_stops_growing() {
        use std::io::Write;

        let dir = temp_dir("settle-grow");
        let path = dir.join("growing.stl");
        fs::write(&path, b"").unwrap();

        let writer_path = path.clone();
        let writer = thread::spawn(move || {
            for _ in 0..10 {
                let mut file = fs::OpenOptions::new()
                    .append(true)
                    .open(&writer_path)
                    .unwrap();
                file.write_all(&[b'x'; 100]).unwrap();
                thread::sleep(Duration::from_millis(60));
            }
        });

        let started = Instant::now();
        assert!(wait_until_file_settled_within(
            &path,
            Duration::from_millis(250),
            Duration::from_secs(5)
        ));
        writer.join().unwrap();
        assert!(
            started.elapsed() >= Duration::from_millis(500),
            "must not import while the writer is still appending"
        );
        assert_eq!(fs::metadata(&path).unwrap().len(), 1000);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_file_is_not_treated_as_finished() {
        let dir = temp_dir("settle-empty");
        let path = dir.join("empty.stl");
        fs::write(&path, b"").unwrap();

        assert!(!wait_until_file_settled_within(
            &path,
            Duration::from_millis(100),
            Duration::from_millis(350)
        ));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn gives_up_quickly_when_the_file_never_appears() {
        let dir = temp_dir("settle-missing");
        let path = dir.join("missing.stl");

        let started = Instant::now();
        assert!(!wait_until_file_settled_within(
            &path,
            Duration::from_millis(100),
            Duration::from_millis(350)
        ));
        assert!(started.elapsed() < Duration::from_secs(3));
        let _ = fs::remove_dir_all(&dir);
    }
}
