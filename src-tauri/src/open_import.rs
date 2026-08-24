use crate::watch::unique_dest;
use std::fs;
use std::path::{Path, PathBuf};

fn is_stl(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("stl"))
        .unwrap_or(false)
}

/// Copy an STL into the library root with collision-safe rename.
/// Does not delete or move `src`. Returns library-relative path (forward slashes).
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

pub fn filter_stl_paths(paths: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
    paths.into_iter().filter(|p| is_stl(p)).collect()
}


#[derive(Debug, PartialEq, Eq)]
pub struct OpenImportItem {
    pub source_name: String,
    pub imported_relative: Option<String>,
    pub error: Option<String>,
}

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

pub fn collect_stl_args(args: &[String]) -> Vec<PathBuf> {
    filter_stl_paths(
        args.iter()
            .skip(1) // argv0
            .filter(|a| !a.starts_with('-'))
            .map(PathBuf::from),
    )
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
}
