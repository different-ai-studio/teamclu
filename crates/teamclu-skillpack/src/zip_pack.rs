//! Zip the files [`crate::build_package_index`] decided to publish.
//!
//! Desktop Share and `amuxd skill team publish` both call this, so the blob
//! uploaded for a folder does not depend on which client packed it.

use std::io::Write;
use std::path::{Path, PathBuf};

use zip::write::SimpleFileOptions;
use zip::ZipWriter;

fn to_native(rel: &str) -> PathBuf {
    if std::path::MAIN_SEPARATOR == '/' {
        PathBuf::from(rel)
    } else {
        PathBuf::from(rel.replace('/', std::path::MAIN_SEPARATOR_STR))
    }
}

/// Zip `included` paths (forward-slash, relative) from `dir`.
///
/// Hidden junk and ignored files are already absent from `included`. Symlinks
/// and other non-files are skipped, matching the desktop packer.
pub fn zip_skill_files(dir: &Path, included: &[String]) -> Result<Vec<u8>, String> {
    let cursor = std::io::Cursor::new(Vec::new());
    let mut writer = ZipWriter::new(cursor);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    for rel in included {
        let full = dir.join(to_native(rel));
        let mut file_opts = opts;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = std::fs::symlink_metadata(&full) {
                if !meta.is_file() {
                    continue;
                }
                file_opts = file_opts.unix_permissions(meta.permissions().mode() & 0o777);
            }
        }
        writer
            .start_file(rel, file_opts)
            .map_err(|e| format!("zip start: {e}"))?;
        let bytes =
            std::fs::read(&full).map_err(|e| format!("Failed to read {}: {e}", full.display()))?;
        writer
            .write_all(&bytes)
            .map_err(|e| format!("zip write: {e}"))?;
    }

    let finished = writer.finish().map_err(|e| format!("zip finish: {e}"))?;
    Ok(finished.into_inner())
}

#[cfg(test)]
mod tests {
    use super::zip_skill_files;

    fn write(dir: &std::path::Path, rel: &str, body: &str) {
        let path = dir.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
    }

    fn zip_names(bytes: &[u8]) -> Vec<String> {
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut names = Vec::new();
        for i in 0..archive.len() {
            names.push(archive.by_index(i).unwrap().name().unwrap().into_owned());
        }
        names.sort();
        names
    }

    #[test]
    fn zip_matches_the_package_index() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("pack");
        write(&dir, "SKILL.md", "---\nname: pack\n---\nbody\n");
        write(&dir, "scripts/run.sh", "#!/bin/sh\n");
        write(&dir, ".DS_Store", "finder");
        write(&dir, ".teamcluignore", "results/\n");
        write(&dir, "results/out.json", "{}\n");
        write(&dir, ".clawhub/origin.json", "{}\n");

        let included = crate::list_managed_paths(&dir).unwrap();
        let names = zip_names(&zip_skill_files(&dir, &included).unwrap());
        assert_eq!(
            names,
            vec![
                ".teamcluignore".to_string(),
                "SKILL.md".to_string(),
                "scripts/run.sh".to_string(),
            ]
        );
    }
}
