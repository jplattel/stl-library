use lib3mf_core::archive::{find_model_path, ArchiveReader, ZipArchiver};
use lib3mf_core::model::resolver::{PartResolver, ResolveOptions, ResolvedMesh};
use lib3mf_core::parser::parse_model;
use std::fs::{self, File};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

/// Convert a .3mf into one or more binary .stl files under `library`/`parent_rel`.
/// `parent_rel` is empty for library root, or e.g. `"UnzippedFolder"`.
/// Returns library-relative paths (forward slashes) that were written.
pub fn convert_3mf_to_library(
    src: &Path,
    library: &Path,
    parent_rel: &str,
) -> Result<Vec<String>, String> {
    let meshes = load_resolved_meshes_with_retry(src)?;
    if meshes.is_empty() {
        return Err("3MF contains no printable meshes".into());
    }

    let dest_dir = if parent_rel.is_empty() {
        library.to_path_buf()
    } else {
        let dir = library.join(parent_rel);
        fs::create_dir_all(&dir).map_err(|e| format!("Create folder failed: {e}"))?;
        dir
    };

    let stem = src
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("model");
    let multi = meshes.len() > 1;
    let mut written = Vec::with_capacity(meshes.len());

    for (index, resolved) in meshes.iter().enumerate() {
        let file_name = if multi {
            format!("{stem}_{}.stl", index + 1)
        } else {
            format!("{stem}.stl")
        };
        let dest = unique_dest(&dest_dir, &file_name);
        write_binary_stl(resolved, &dest)?;
        let rel = dest
            .strip_prefix(library)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| {
                dest.file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| file_name.clone())
            });
        written.push(rel);
    }

    Ok(written)
}

fn load_resolved_meshes_with_retry(src: &Path) -> Result<Vec<ResolvedMesh>, String> {
    let mut last_err = String::from("Could not read 3MF");
    for attempt in 0..8 {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(150 * attempt as u64));
        }
        match load_resolved_meshes(src) {
            Ok(meshes) => return Ok(meshes),
            Err(err) => last_err = err,
        }
    }
    Err(last_err)
}

fn load_resolved_meshes(src: &Path) -> Result<Vec<ResolvedMesh>, String> {
    let file = File::open(src).map_err(|e| format!("Open 3MF failed: {e}"))?;
    let mut archiver = ZipArchiver::new(file).map_err(|e| format!("Invalid 3MF archive: {e}"))?;
    let model_path =
        find_model_path(&mut archiver).map_err(|e| format!("3MF model not found: {e}"))?;
    let data = archiver
        .read_entry(&model_path)
        .map_err(|e| format!("Read 3MF model failed: {e}"))?;
    let model =
        parse_model(Cursor::new(data)).map_err(|e| format!("Parse 3MF model failed: {e}"))?;

    let mut resolver = PartResolver::new(&mut archiver, model);
    resolver
        .resolve_meshes(&ResolveOptions::default())
        .map_err(|e| format!("Resolve 3MF meshes failed: {e}"))
}

fn write_binary_stl(resolved: &ResolvedMesh, dest: &Path) -> Result<(), String> {
    let mesh = &resolved.mesh;
    let transform = resolved.transform;
    let mut triangles: Vec<(glam::Vec3, glam::Vec3, glam::Vec3)> =
        Vec::with_capacity(mesh.triangles.len());

    for tri in &mesh.triangles {
        let v1_local = mesh
            .vertices
            .get(tri.v1 as usize)
            .ok_or_else(|| "Invalid triangle vertex index".to_string())?;
        let v2_local = mesh
            .vertices
            .get(tri.v2 as usize)
            .ok_or_else(|| "Invalid triangle vertex index".to_string())?;
        let v3_local = mesh
            .vertices
            .get(tri.v3 as usize)
            .ok_or_else(|| "Invalid triangle vertex index".to_string())?;

        let v1 = transform.transform_point3(glam::Vec3::new(v1_local.x, v1_local.y, v1_local.z));
        let v2 = transform.transform_point3(glam::Vec3::new(v2_local.x, v2_local.y, v2_local.z));
        let v3 = transform.transform_point3(glam::Vec3::new(v3_local.x, v3_local.y, v3_local.z));
        triangles.push((v1, v2, v3));
    }

    let mut out = File::create(dest).map_err(|e| format!("Create STL failed: {e}"))?;
    out.write_all(&[0u8; 80])
        .map_err(|e| format!("Write STL header failed: {e}"))?;
    out.write_all(&(triangles.len() as u32).to_le_bytes())
        .map_err(|e| format!("Write STL count failed: {e}"))?;

    for (v1, v2, v3) in triangles {
        write_f32_le(&mut out, 0.0)?;
        write_f32_le(&mut out, 0.0)?;
        write_f32_le(&mut out, 0.0)?;
        write_vec3_le(&mut out, v1)?;
        write_vec3_le(&mut out, v2)?;
        write_vec3_le(&mut out, v3)?;
        out.write_all(&0u16.to_le_bytes())
            .map_err(|e| format!("Write STL attribute failed: {e}"))?;
    }

    Ok(())
}

fn write_vec3_le(out: &mut File, v: glam::Vec3) -> Result<(), String> {
    write_f32_le(out, v.x)?;
    write_f32_le(out, v.y)?;
    write_f32_le(out, v.z)?;
    Ok(())
}

fn write_f32_le(out: &mut File, value: f32) -> Result<(), String> {
    out.write_all(&value.to_le_bytes())
        .map_err(|e| format!("Write STL float failed: {e}"))
}

fn unique_dest(dest_dir: &Path, name: &str) -> PathBuf {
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
