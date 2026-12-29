use std::path::Path;

pub fn extension_eq(path: &Path, ext: &str) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case(ext))
        .unwrap_or(false)
}

pub fn is_stl(path: &Path) -> bool {
    extension_eq(path, "stl")
}

pub fn is_3mf(path: &Path) -> bool {
    extension_eq(path, "3mf")
}

pub fn is_model_file(path: &Path) -> bool {
    is_stl(path) || is_3mf(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn recognizes_stl_and_3mf_case_insensitively() {
        assert!(is_stl(Path::new("part.STL")));
        assert!(is_3mf(Path::new("model.3MF")));
        assert!(is_model_file(Path::new("a/b/thing.3mf")));
        assert!(is_model_file(Path::new("thing.stl")));
        assert!(!is_model_file(Path::new("notes.txt")));
        assert!(!is_model_file(&PathBuf::from("noext")));
    }
}
