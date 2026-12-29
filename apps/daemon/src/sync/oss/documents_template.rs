//! The starter documents library a brand-new team gets once.
//!
//! A new team used to start with a completely empty `documents/` root, so every
//! team had to invent the folder layout and the document conventions from
//! scratch before anything could be written down (issue #2796). This module
//! carries the fixed template — company profile, roles, HR policies,
//! admin/finance rules, business SOPs, training — that the sync engine lays
//! down for a team that has never had any documents.
//!
//! Deliberately narrow:
//!
//! - **Documents only.** `knowledge/` still grows as a Wiki compiled from
//!   `documents/` by "维护 Wiki"; nothing is written under `knowledge/`.
//! - **One-shot, never re-applied.** The engine seeds only when the full
//!   manifest holds no `documents/` row at all (a team with history — even a
//!   team that deleted everything — is left alone; see
//!   `should_seed_documents_template` in `engine`).
//! - **Never overwrites.** A file that already exists on disk is skipped, so a
//!   user edit is safe even if the seed runs again before the first push.
//! - **Ordinary sync content afterwards.** Once written, the files are scanned
//!   and pushed like anything the user typed; the team owns them from that
//!   moment and may rename, edit or delete them freely.

use std::path::Path;

/// One template file: path relative to the sync content root (always under
/// `documents/`) plus its body.
pub struct TemplateFile {
    pub rel_path: &'static str,
    pub body: &'static str,
}

macro_rules! template_file {
    ($rel:literal, $asset:literal) => {
        TemplateFile {
            rel_path: concat!("documents/", $rel),
            body: include_str!(concat!("../../../assets/documents-templates/", $asset)),
        }
    };
}

/// The template, in the order it is written to disk. Directory names are
/// Chinese on purpose — the folder names are what a traditional company reads
/// first, and the sync path validator allows them (segment limit 255 bytes).
pub const TEMPLATE_FILES: &[TemplateFile] = &[
    template_file!("使用说明.md", "使用说明.md"),
    template_file!("公司介绍/填写说明.md", "公司介绍/填写说明.md"),
    template_file!("公司介绍/公司简介.md", "公司介绍/公司简介.md"),
    template_file!("公司介绍/组织架构.md", "公司介绍/组织架构.md"),
    template_file!("公司介绍/企业文化.md", "公司介绍/企业文化.md"),
    template_file!("岗位中心/填写说明.md", "岗位中心/填写说明.md"),
    template_file!("岗位中心/岗位职责说明.md", "岗位中心/岗位职责说明.md"),
    template_file!("人事制度/填写说明.md", "人事制度/填写说明.md"),
    template_file!("人事制度/入职与试用期.md", "人事制度/入职与试用期.md"),
    template_file!("人事制度/考勤与请假.md", "人事制度/考勤与请假.md"),
    template_file!("人事制度/离职与交接.md", "人事制度/离职与交接.md"),
    template_file!("行政与财务制度/填写说明.md", "行政与财务制度/填写说明.md"),
    template_file!("行政与财务制度/报销与审批.md", "行政与财务制度/报销与审批.md"),
    template_file!("行政与财务制度/采购与合同.md", "行政与财务制度/采购与合同.md"),
    template_file!("行政与财务制度/用章与资质.md", "行政与财务制度/用章与资质.md"),
    template_file!("业务流程SOP/填写说明.md", "业务流程SOP/填写说明.md"),
    template_file!("培训与手册/填写说明.md", "培训与手册/填写说明.md"),
];

/// Write the template under `content_root`, skipping any file that already
/// exists. Returns how many files were created.
pub fn seed_documents_template(content_root: &Path) -> std::io::Result<usize> {
    let mut written = 0;
    for file in TEMPLATE_FILES {
        let abs = content_root.join(file.rel_path);
        if abs.exists() {
            continue;
        }
        if let Some(parent) = abs.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&abs, file.body)?;
        written += 1;
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_template_path_is_under_documents_and_unique() {
        let mut seen = std::collections::HashSet::new();
        for file in TEMPLATE_FILES {
            assert!(file.rel_path.starts_with("documents/"));
            assert!(file.rel_path.ends_with(".md"));
            assert!(seen.insert(file.rel_path), "duplicate: {}", file.rel_path);
            assert!(!file.body.trim().is_empty(), "empty: {}", file.rel_path);
        }
    }

    /// The directory skeleton agreed in issue #2796: six Chinese top-level
    /// folders, each opening with a 填写说明 (the root carries 使用说明 instead).
    #[test]
    fn the_skeleton_is_the_agreed_six_folders() {
        let mut top: Vec<&str> = TEMPLATE_FILES
            .iter()
            .filter_map(|f| f.rel_path.strip_prefix("documents/"))
            .filter_map(|p| p.split('/').next())
            .filter(|seg| !seg.ends_with(".md"))
            .collect();
        top.sort_unstable();
        top.dedup();
        let expected = [
            "业务流程SOP",
            "人事制度",
            "公司介绍",
            "培训与手册",
            "岗位中心",
            "行政与财务制度",
        ];
        assert_eq!(top.len(), expected.len());
        for name in expected {
            assert!(top.contains(&name), "missing folder: {name}");
        }

        for folder in &top {
            let intro = format!("documents/{folder}/填写说明.md");
            assert!(TEMPLATE_FILES.iter().any(|f| f.rel_path == intro));
        }
        assert!(TEMPLATE_FILES.iter().any(|f| f.rel_path == "documents/使用说明.md"));
    }

    #[test]
    fn nothing_in_the_template_touches_the_knowledge_root() {
        for file in TEMPLATE_FILES {
            assert!(!file.rel_path.starts_with("knowledge/"));
        }
    }

    #[test]
    fn seeding_writes_every_file_and_creates_the_folders() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("documents")).unwrap();

        let written = seed_documents_template(root).unwrap();
        assert_eq!(written, TEMPLATE_FILES.len());
        for file in TEMPLATE_FILES {
            let abs = root.join(file.rel_path);
            assert!(abs.is_file(), "missing {}", file.rel_path);
            assert_eq!(std::fs::read_to_string(&abs).unwrap(), file.body);
        }
    }

    #[test]
    fn seeding_never_overwrites_an_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("documents")).unwrap();

        seed_documents_template(root).unwrap();

        // The user edits one file and deletes another; a second seed must not
        // clobber the edit. Only the missing file is written again.
        let edited = root.join("documents/公司介绍/公司简介.md");
        std::fs::write(&edited, "我们的内容\n").unwrap();
        let deleted = root.join("documents/人事制度/考勤与请假.md");
        std::fs::remove_file(&deleted).unwrap();

        let written = seed_documents_template(root).unwrap();
        assert_eq!(written, 1);
        assert_eq!(std::fs::read_to_string(&edited).unwrap(), "我们的内容\n");
        assert!(deleted.is_file());
    }

    #[test]
    fn seeding_leaves_unrelated_documents_alone() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("documents/已有资料")).unwrap();
        let existing = root.join("documents/已有资料/制度.md");
        std::fs::write(&existing, "old\n").unwrap();

        seed_documents_template(root).unwrap();
        assert_eq!(std::fs::read_to_string(&existing).unwrap(), "old\n");
    }
}
