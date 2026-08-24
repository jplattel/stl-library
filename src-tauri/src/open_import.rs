use crate::watch::unique_dest;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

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
