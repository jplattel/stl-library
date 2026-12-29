use crate::model_file::{is_3mf, is_stl};
use glam::Vec3;
use lib3mf_core::archive::{find_model_path, ArchiveReader, ZipArchiver};
use lib3mf_core::model::resolver::{PartResolver, ResolveOptions, ResolvedMesh};
use lib3mf_core::model::Mesh;
use lib3mf_core::parser::parse_model;
use std::fs::File;
use std::io::Cursor;
use std::path::Path;
use std::thread;
use std::time::Duration;

/// Default triangle budget for 3MF preview STLs (modal).
const DEFAULT_PREVIEW_TRIANGLES: u32 = 350_000;

/// Read bytes for thumbnail / modal preview.
/// STL files are returned as-is; 3MF files are resolved and merged into one binary STL.
/// `max_triangles` caps 3MF preview density so multi-part / high-res files stay interactive.
pub fn preview_stl_bytes(src: &Path, max_triangles: Option<u32>) -> Result<Vec<u8>, String> {
    if is_stl(src) {
        std::fs::read(src).map_err(|e| e.to_string())
    } else if is_3mf(src) {
        preview_3mf_stl_bytes(src, max_triangles)
    } else {
        Err("Unsupported preview type".into())
    }
}

fn preview_3mf_stl_bytes(src: &Path, max_triangles: Option<u32>) -> Result<Vec<u8>, String> {
    write_combined_binary_stl(
        &load_resolved_meshes_with_retry(src)?,
        max_triangles.unwrap_or(DEFAULT_PREVIEW_TRIANGLES),
    )
}

fn load_resolved_meshes_with_retry(src: &Path) -> Result<Vec<ResolvedMesh>, String> {
    let mut last_err = String::from("Could not read 3MF");
    for attempt in 0..8 {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(150 * attempt as u64));
        }
        match load_resolved_meshes(src) {
            Ok(meshes) => return Ok(meshes),
            Err(err) if !is_retryable_3mf_error(&err) => return Err(err),
            Err(err) => last_err = err,
        }
    }
    Err(last_err)
}

fn is_retryable_3mf_error(err: &str) -> bool {
    err.contains("Open 3MF failed")
        || err.contains("Read 3MF model failed")
        || err.contains("3MF model not found")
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

fn transformed_vertex(mesh: &Mesh, transform: glam::Mat4, index: u32) -> Result<Vec3, String> {
    let v = mesh
        .vertices
        .get(index as usize)
        .ok_or_else(|| "Invalid triangle vertex index".to_string())?;
    Ok(transform.transform_point3(Vec3::new(v.x, v.y, v.z)))
}

fn mesh_triangle_counts(meshes: &[ResolvedMesh]) -> Vec<usize> {
    meshes.iter().map(|m| m.mesh.triangles.len()).collect()
}

/// Keep every part visible: each non-empty mesh gets a proportional slice of `budget`.
fn triangles_to_keep(counts: &[usize], budget: usize) -> Vec<usize> {
    let total: usize = counts.iter().sum();
    if total == 0 || total <= budget {
        return counts.to_vec();
    }
    counts
        .iter()
        .map(|&count| {
            if count == 0 {
                0
            } else {
                ((count as u64 * budget as u64) / total as u64).max(1) as usize
            }
        })
        .collect()
}

fn write_combined_binary_stl(
    meshes: &[ResolvedMesh],
    max_triangles: u32,
) -> Result<Vec<u8>, String> {
    let counts = mesh_triangle_counts(meshes);
    let keep = triangles_to_keep(&counts, max_triangles.max(1) as usize);
    let planned: usize = keep
        .iter()
        .copied()
        .sum::<usize>()
        .min(max_triangles.max(1) as usize);
    if planned == 0 {
        return Err("3MF contains no printable meshes".into());
    }

    let mut out = Vec::with_capacity(84 + planned * 50);
    out.extend_from_slice(&[0u8; 80]);
    out.extend_from_slice(&(planned as u32).to_le_bytes());

    let mut written = 0usize;
    for (resolved, &take) in meshes.iter().zip(keep.iter()) {
        let n = resolved.mesh.triangles.len();
        if take == 0 || n == 0 || written >= planned {
            continue;
        }
        let take = take.min(planned - written);
        for i in 0..take {
            let idx = if take >= n { i } else { i * n / take };
            let tri = &resolved.mesh.triangles[idx];
            let v1 = transformed_vertex(&resolved.mesh, resolved.transform, tri.v1)?;
            let v2 = transformed_vertex(&resolved.mesh, resolved.transform, tri.v2)?;
            let v3 = transformed_vertex(&resolved.mesh, resolved.transform, tri.v3)?;
            let normal = (v2 - v1).cross(v3 - v1).normalize_or_zero();
            append_vec3_le(&mut out, normal);
            append_vec3_le(&mut out, v1);
            append_vec3_le(&mut out, v2);
            append_vec3_le(&mut out, v3);
            out.extend_from_slice(&0u16.to_le_bytes());
            written += 1;
        }
    }

    let actual = written as u32;
    out[80..84].copy_from_slice(&actual.to_le_bytes());
    Ok(out)
}

fn append_vec3_le(out: &mut Vec<u8>, v: Vec3) {
    append_f32_le(out, v.x);
    append_f32_le(out, v.y);
    append_f32_le(out, v.z);
}

fn append_f32_le(out: &mut Vec<u8>, value: f32) {
    out.extend_from_slice(&value.to_le_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;
    use lib3mf_core::model::{BuildItem, Geometry, Mesh, Object, ObjectType, ResourceId};
    use lib3mf_core::Model;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("stl-3mf-{label}-{nanos}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn triangle_object(id: u32, origin_x: f32) -> Object {
        let mut mesh = Mesh::new();
        mesh.add_vertex(origin_x, 0.0, 0.0);
        mesh.add_vertex(origin_x + 1.0, 0.0, 0.0);
        mesh.add_vertex(origin_x, 1.0, 0.0);
        mesh.add_triangle(0, 1, 2);
        Object {
            id: ResourceId(id),
            object_type: ObjectType::Model,
            name: None,
            part_number: None,
            uuid: None,
            pid: None,
            pindex: None,
            thumbnail: None,
            geometry: Geometry::Mesh(mesh),
        }
    }

    fn write_test_3mf(path: &Path, object_count: u32) {
        let mut model = Model::default();
        for i in 0..object_count {
            let id = i + 1;
            model
                .resources
                .add_object(triangle_object(id, i as f32))
                .unwrap();
            model.build.items.push(BuildItem {
                object_id: ResourceId(id),
                uuid: None,
                path: None,
                part_number: None,
                transform: glam::Mat4::IDENTITY,
                printable: None,
            });
        }
        let file = File::create(path).unwrap();
        model.write(file).expect("write 3MF");
    }

    fn stl_triangle_count(bytes: &[u8]) -> u32 {
        assert!(bytes.len() >= 84);
        u32::from_le_bytes(bytes[80..84].try_into().unwrap())
    }

    #[test]
    fn preview_multi_mesh_3mf_returns_combined_stl() {
        let dir = temp_dir("multi");
        let src = dir.join("model.3mf");
        write_test_3mf(&src, 2);

        let bytes = preview_3mf_stl_bytes(&src, None).unwrap();
        assert!(!bytes.is_empty());
        assert_eq!(stl_triangle_count(&bytes), 2);
        assert_eq!(bytes.len(), 84 + 2 * 50);
        let normal_z = f32::from_le_bytes(bytes[92..96].try_into().unwrap());
        assert!(
            normal_z.abs() > 0.9,
            "preview faces need real normals so they light like an STL"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_3mf_respects_triangle_budget() {
        let dir = temp_dir("budget");
        let src = dir.join("model.3mf");
        write_test_3mf(&src, 6);

        let bytes = preview_3mf_stl_bytes(&src, Some(2)).unwrap();
        assert_eq!(stl_triangle_count(&bytes), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_invalid_archive_errors() {
        let dir = temp_dir("bad");
        let src = dir.join("broken.3mf");
        fs::write(&src, b"not a zip").unwrap();

        let err = preview_3mf_stl_bytes(&src, None).unwrap_err();
        assert!(
            err.to_lowercase().contains("invalid") || err.to_lowercase().contains("3mf"),
            "unexpected error: {err}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_stl_bytes_reads_stl_as_is() {
        let dir = temp_dir("stl");
        let src = dir.join("part.stl");
        fs::write(&src, b"solid part").unwrap();
        assert_eq!(preview_stl_bytes(&src, None).unwrap(), b"solid part");
        let _ = fs::remove_dir_all(&dir);
    }
}
