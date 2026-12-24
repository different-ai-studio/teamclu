//! First-time publish of a personal skill into the team registry.
//!
//! This is the daemon-side of desktop Share (`sharePersonalSkill` in
//! `packages/app/src/stores/team-share-browser.ts`): the same slug rules, the
//! same duplicate check before any bytes are uploaded, the same blob
//! prepare/PUT/complete plus `POST /v1/teams/:id/skills`, then a local install
//! under `~/.agents/skills` stamped the way Share's `team_skill_install_from_dir`
//! stamps it. The cloud API still decides membership (403) and rejects a slug
//! that appeared since the duplicate check (409).

use std::path::{Path, PathBuf};

use teamclu_skillpack::{
    assert_publishable_slug, build_manifest, build_package_index, canonical_publish_slug,
    check_publish_limits, read_origin, sha256_hex, skill_slug_is_publishable, skill_slug_nfc,
    swap_managed_files, write_origin, write_registry_frontmatter, zip_skill_files, RegistryFields,
    SkillOrigin, ORIGIN_VERSION, SKILL_MD, SOURCE_TEAM,
};

use crate::backend::{Backend, BackendError, TeamSkillRow};

const CATEGORIES: &[&str] = &[
    "general",
    "coding",
    "devops",
    "data",
    "research",
    "writing",
    "communication",
    "integration",
];

const SUMMARY_MAX: usize = 200;
const DISPLAY_NAME_MAX: usize = 120;
const DEFAULT_CHANGELOG: &str = "v1: shared from personal skill";

/// Where the published pack is written. Tests pass temp dirs; the HTTP handler
/// passes the real home.
pub struct PublishLayout {
    /// `~/.agents/skills` — the working copy agents load.
    pub skills_root: PathBuf,
    /// The daemon's remote snapshot (`~/.amuxd/teams/<id>/cloud/skills`).
    pub cache_root: PathBuf,
    /// Home directory. A personal folder outside it is left in place.
    pub home: PathBuf,
}

pub struct PublishRequest {
    pub slug: String,
    pub from_dir: PathBuf,
    pub display_name: Option<String>,
    pub summary: String,
    pub category: String,
    pub when_to_use: String,
    pub when_not_to_use: String,
    pub changelog: String,
    pub requires: Option<Vec<String>>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishOutcome {
    pub skill: TeamSkillRow,
    pub version: i64,
    pub install_path: String,
    pub resumed: bool,
    pub retired_path: Option<String>,
    pub content_hash: Option<String>,
}

#[derive(Debug)]
pub enum PublishError {
    Invalid(String),
    Forbidden(String),
    Auth(String),
    Conflict(String),
    /// The registry row exists. Retrying publish installs it instead of
    /// uploading again.
    Incomplete(String),
    Upstream(String),
}

impl PublishError {
    pub fn message(&self) -> &str {
        match self {
            Self::Invalid(m)
            | Self::Forbidden(m)
            | Self::Auth(m)
            | Self::Conflict(m)
            | Self::Incomplete(m)
            | Self::Upstream(m) => m,
        }
    }
}

/// What `draft show` says when the slug was never published.
pub fn unpublished_team_skill_message(slug: &str) -> String {
    format!(
        "team skill {slug} not found in registry. Publish a personal skill into the team for the first time with `amuxd skill team publish {slug} --from-dir <personal skill directory> --summary <text>`"
    )
}

/// True when Share would move the personal folder aside.
///
/// The same id is one skill. A publishable folder name the author deliberately
/// changed (`other-name` published as `wecomapi-customer`) stays.
pub fn should_retire_personal_on_share(filename: &str, published_slug: &str) -> bool {
    let source = canonical_publish_slug(filename);
    let filename_nfc = skill_slug_nfc(filename);
    let source_is_publishable = skill_slug_is_publishable(&source) && source == filename_nfc;
    !(source_is_publishable && source != published_slug)
}

struct Inspected {
    /// Frontmatter `name`, when the author did not pass a display name.
    front_name: Option<String>,
}

struct Packed {
    bytes: Vec<u8>,
    hash: String,
    size: u64,
}

pub async fn publish_personal_skill(
    backend: &dyn Backend,
    team_id: &str,
    request: PublishRequest,
    layout: PublishLayout,
) -> Result<PublishOutcome, PublishError> {
    let slug = canonical_publish_slug(&request.slug);
    if slug.is_empty() {
        return Err(PublishError::Invalid(
            "the skill slug must not be empty".into(),
        ));
    }
    assert_publishable_slug(&slug).map_err(|m| PublishError::Invalid(m.to_string()))?;

    let summary = request.summary.trim().to_string();
    if summary.is_empty() {
        return Err(PublishError::Invalid("summary is required".into()));
    }
    if summary.chars().count() > SUMMARY_MAX {
        return Err(PublishError::Invalid(
            "summary must be 200 characters or fewer".into(),
        ));
    }
    let category = request.category.trim().to_ascii_lowercase();
    let category = if category.is_empty() {
        "general".to_string()
    } else {
        category
    };
    if !CATEGORIES.contains(&category.as_str()) {
        return Err(PublishError::Invalid(format!(
            "category must be one of: {}",
            CATEGORIES.join(", ")
        )));
    }
    let changelog = {
        let trimmed = request.changelog.trim();
        if trimmed.is_empty() {
            DEFAULT_CHANGELOG.to_string()
        } else {
            trimmed.to_string()
        }
    };
    let when_to_use = request.when_to_use.trim().to_string();
    let when_not_to_use = request.when_not_to_use.trim().to_string();
    let requires = normalize_requires(request.requires.as_deref());

    let source = std::fs::canonicalize(&request.from_dir).map_err(|_| {
        PublishError::Invalid(format!(
            "Skill directory not found: {}",
            request.from_dir.display()
        ))
    })?;
    let inspected = inspect_skill_dir(&source)?;
    let display_name = team_skill_display_name(
        request
            .display_name
            .as_deref()
            .or(inspected.front_name.as_deref()),
        &slug,
    );

    let actor_id = backend.actor_id().to_string();
    let rows = backend
        .team_skills(team_id)
        .await
        .map_err(classify_backend)?;
    let existing = rows.into_iter().find(|row| row.slug == slug);
    let resumed = match existing {
        Some(row) => {
            if row.installed || !is_resumable_share(&row, &actor_id) {
                return Err(PublishError::Conflict(taken_message(&row)));
            }
            Some(row)
        }
        None => None,
    };

    let (row, content_hash, resumed) = if let Some(row) = resumed {
        (row, None, true)
    } else {
        let packed = pack_dir(&source)?;
        upload_and_create(
            backend,
            team_id,
            &slug,
            &display_name,
            &summary,
            &category,
            &when_to_use,
            &when_not_to_use,
            &changelog,
            requires.as_ref(),
            &packed,
        )
        .await
        .map(|row| (row, Some(packed.hash), false))?
    };

    let version = if row.latest_version > 0 {
        row.latest_version
    } else {
        1
    };
    let install_path = layout.skills_root.join(&slug);
    if let Err(err) = materialize(&source, &install_path, team_id, &row, version) {
        return Err(PublishError::Incomplete(incomplete_message(
            &slug, &source, &err,
        )));
    }
    if let Err(err) = write_team_lock(&layout.skills_root, &slug, version) {
        tracing::warn!(slug = %slug, error = %err, "team skill lockfile update failed");
    }
    let cache_path = layout.cache_root.join(&slug);
    if let Err(err) = materialize(&source, &cache_path, team_id, &row, version) {
        tracing::warn!(slug = %slug, error = %err, "team skill cache install failed");
    }

    if let Err(err) = backend
        .record_team_skill_install(team_id, &slug, version)
        .await
    {
        return Err(PublishError::Incomplete(incomplete_message(
            &slug,
            &source,
            &classify_backend(err).message(),
        )));
    }

    let retired_path = if should_retire_personal_on_share(
        source.file_name().and_then(|n| n.to_str()).unwrap_or(""),
        &slug,
    ) {
        retire_personal(&source, &slug, &layout.home, &install_path)
    } else {
        None
    };

    let mut skill = row;
    skill.installed = true;
    skill.installed_version = Some(version);
    tracing::info!(team_id, slug = %slug, resumed, "published personal skill to the team registry");
    Ok(PublishOutcome {
        skill,
        version,
        install_path: install_path.display().to_string(),
        resumed,
        retired_path: retired_path.map(|p| p.display().to_string()),
        content_hash,
    })
}

fn is_resumable_share(row: &TeamSkillRow, actor_id: &str) -> bool {
    !actor_id.is_empty()
        && row.created_by.as_deref() == Some(actor_id)
        && row.latest_version == 1
        && !row.installed
}

fn taken_message(row: &TeamSkillRow) -> String {
    if row.installed {
        format!(
            "a skill named {slug} is already in the team registry and installed for this agent. Edit it with `amuxd skill team draft push {slug} --digest <digest> --from-dir <dir>`. A new version is published from the team Skills page.",
            slug = row.slug
        )
    } else {
        let version = if row.latest_version > 0 {
            row.latest_version
        } else {
            1
        };
        format!(
            "a skill named {slug} already exists in this team. Pick another slug, or install the existing one with `amuxd skill team install {slug} --version {version}`.",
            slug = row.slug
        )
    }
}

fn incomplete_message(slug: &str, source: &Path, err: &str) -> String {
    format!(
        "skill {slug} is in the team registry but the local install did not finish: {err}. Retry `amuxd skill team publish {slug} --from-dir {} --summary <text>`",
        source.display()
    )
}

fn normalize_requires(raw: Option<&[String]>) -> Option<Vec<String>> {
    let items: Vec<String> = raw
        .unwrap_or(&[])
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if items.is_empty() {
        None
    } else {
        Some(items)
    }
}

/// Desktop `teamSkillDisplayName`: strip controls, NFC, clip to 120, else the slug.
fn team_skill_display_name(name: Option<&str>, fallback: &str) -> String {
    let stripped: String = name
        .unwrap_or("")
        .chars()
        .filter(|ch| {
            let cp = u32::from(*ch);
            cp > 0x1f && cp != 0x7f
        })
        .collect();
    let nfc = skill_slug_nfc(stripped.trim());
    let clipped: String = nfc.chars().take(DISPLAY_NAME_MAX).collect();
    let clipped = clipped.trim();
    if clipped.is_empty() {
        fallback.to_string()
    } else {
        clipped.to_string()
    }
}

fn inspect_skill_dir(dir: &Path) -> Result<Inspected, PublishError> {
    if !dir.is_dir() {
        return Err(PublishError::Invalid(format!(
            "Skill directory not found: {}",
            dir.display()
        )));
    }
    let skill_md_path = dir.join(SKILL_MD);
    if !skill_md_path.is_file() {
        return Err(PublishError::Invalid(
            "Skill directory must contain SKILL.md".into(),
        ));
    }
    let skill_md = std::fs::read_to_string(&skill_md_path)
        .map_err(|e| PublishError::Invalid(format!("Failed to read SKILL.md: {e}")))?;
    let parsed = teamclu_types::skill_frontmatter::parse_frontmatter(&skill_md);
    if !parsed.has_frontmatter || parsed.string("name").is_none() {
        return Err(PublishError::Invalid(
            "SKILL.md must begin with valid frontmatter including name".into(),
        ));
    }
    Ok(Inspected {
        front_name: parsed.string("name").map(str::to_owned),
    })
}

fn pack_dir(dir: &Path) -> Result<Packed, PublishError> {
    let index = build_package_index(dir)
        .map_err(|e| PublishError::Invalid(format!("Failed to index skill files: {e}")))?;
    if !index.invalid.is_empty() {
        let paths = index
            .invalid
            .iter()
            .map(|p| p.path.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        return Err(PublishError::Invalid(format!(
            "skill pack contains unpublishable paths: {paths}"
        )));
    }
    check_publish_limits(dir, &index.included).map_err(|e| PublishError::Invalid(e.to_string()))?;
    let bytes = zip_skill_files(dir, &index.included).map_err(PublishError::Invalid)?;
    let hash = sha256_hex(&bytes);
    let size = bytes.len() as u64;
    Ok(Packed { bytes, hash, size })
}

async fn upload_and_create(
    backend: &dyn Backend,
    team_id: &str,
    slug: &str,
    display_name: &str,
    summary: &str,
    category: &str,
    when_to_use: &str,
    when_not_to_use: &str,
    changelog: &str,
    requires: Option<&Vec<String>>,
    packed: &Packed,
) -> Result<TeamSkillRow, PublishError> {
    let prepared = backend
        .prepare_team_skill_blob(team_id, &packed.hash, packed.size)
        .await
        .map_err(classify_backend)?;
    if prepared.requires_upload {
        let url = prepared
            .presigned_put
            .filter(|u| !u.is_empty())
            .ok_or_else(|| {
                PublishError::Upstream(
                    "skill blob prepare required upload but returned no URL".into(),
                )
            })?;
        put_zip(&url, packed.bytes.clone()).await?;
    }
    backend
        .complete_team_skill_blob(team_id, &packed.hash, packed.size)
        .await
        .map_err(classify_backend)?;

    let body = serde_json::json!({
        "slug": slug,
        "displayName": display_name,
        "summary": summary,
        "category": category,
        "whenToUse": when_to_use,
        "whenNotToUse": when_not_to_use,
        "changelog": changelog,
        "contentHash": packed.hash,
        "size": packed.size,
        "requires": requires,
    });
    backend
        .create_team_skill(team_id, &body)
        .await
        .map_err(classify_backend)
}

async fn put_zip(url: &str, bytes: Vec<u8>) -> Result<(), PublishError> {
    let http = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| PublishError::Upstream(format!("skill blob client: {e}")))?;
    // No bearer token: the URL is a presigned object-storage PUT, same as desktop.
    let resp = http
        .put(url)
        .header("x-upsert", "true")
        .body(bytes)
        .send()
        .await
        .map_err(|e| PublishError::Upstream(format!("skill blob PUT failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(PublishError::Upstream(format!(
            "skill blob PUT HTTP {}",
            resp.status()
        )));
    }
    Ok(())
}

fn materialize(
    source: &Path,
    target: &Path,
    team_id: &str,
    row: &TeamSkillRow,
    version: i64,
) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Failed to create skills dir: {e}"))?;
    }
    let baseline = read_origin(target).and_then(|o| o.files);
    swap_managed_files(target, source, baseline.as_ref())
        .map_err(|e| format!("Failed to install skill files: {e}"))?;
    let requires = requires_list(row.requires.as_ref());
    write_registry_frontmatter(
        target,
        &RegistryFields {
            slug: &row.slug,
            version,
            owner: row.owner_actor_id.as_deref(),
            category: Some(row.category.as_str()),
            summary: Some(row.summary.as_str()),
            when_to_use: Some(row.when_to_use.as_str()),
            when_not_to_use: Some(row.when_not_to_use.as_str()),
            requires: requires.as_deref(),
        },
    )
    .map_err(|e| format!("Failed to write SKILL.md: {e}"))?;
    let files =
        build_manifest(target).map_err(|e| format!("Failed to record installed state: {e}"))?;
    write_origin(
        target,
        &SkillOrigin {
            version: ORIGIN_VERSION,
            registry: SOURCE_TEAM.to_string(),
            slug: row.slug.clone(),
            installed_version: version.to_string(),
            installed_at: now_millis(),
            team_id: Some(team_id.to_string()),
            files: Some(files),
        },
    )
    .map_err(|e| format!("origin.json: {e}"))?;
    Ok(())
}

fn requires_list(value: Option<&serde_json::Value>) -> Option<Vec<String>> {
    let items = value?.as_array()?;
    let out: Vec<String> = items
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn write_team_lock(skills_root: &Path, slug: &str, version: i64) -> Result<(), String> {
    let base = skills_root
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| skills_root.to_path_buf());
    let path = base.join(".clawhub").join("lock.json");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create .clawhub dir: {e}"))?;
    }
    let mut root: serde_json::Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_else(|| serde_json::json!({ "version": 1, "skills": {} }));
    if !root["skills"].is_object() {
        root["skills"] = serde_json::json!({});
    }
    root["version"] = serde_json::json!(1);
    root["skills"][slug] = serde_json::json!({
        "version": version.to_string(),
        "installedAt": now_millis(),
        "source": SOURCE_TEAM,
    });
    let json = serde_json::to_string_pretty(&root)
        .map_err(|e| format!("Failed to serialize lockfile: {e}"))?;
    std::fs::write(&path, format!("{json}\n")).map_err(|e| format!("Failed to write lockfile: {e}"))
}

fn retire_personal(source: &Path, slug: &str, home: &Path, install_path: &Path) -> Option<PathBuf> {
    let source = dunce::canonicalize(source).ok()?;
    if !source.is_dir() || !source.join(SKILL_MD).is_file() {
        return None;
    }
    if dunce::canonicalize(install_path)
        .map(|pack| pack == source)
        .unwrap_or(false)
    {
        return None;
    }
    let home = dunce::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    if !source.starts_with(&home) {
        return None;
    }
    let trash = home.join(".agents").join(".skill-trash");
    std::fs::create_dir_all(&trash).ok()?;
    let dest = trash.join(format!("{slug}-{}", now_millis()));
    std::fs::rename(&source, &dest).ok()?;
    Some(dest)
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn classify_backend(err: BackendError) -> PublishError {
    match err {
        BackendError::Auth(message) => PublishError::Auth(message),
        BackendError::Validation(message) => PublishError::Invalid(message),
        BackendError::Provider { code, message, .. } => match code.as_deref() {
            Some("forbidden") => PublishError::Forbidden(message),
            Some("conflict") => PublishError::Conflict(message),
            Some("validation_failed") | Some("blob_unverified") => PublishError::Invalid(message),
            _ if message.contains("not a member") => PublishError::Forbidden(message),
            _ if message.contains("already exists") => PublishError::Conflict(message),
            _ => PublishError::Upstream(match code {
                Some(code) => format!("{code}: {message}"),
                None => message,
            }),
        },
        other => PublishError::Upstream(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::mock::MockBackend;

    fn skill_md(name: &str) -> String {
        format!("---\nname: {name}\ndescription: d\n---\nbody\n")
    }

    fn write_skill(dir: &Path, name: &str) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("SKILL.md"), skill_md(name)).unwrap();
    }

    struct Fixture {
        home: tempfile::TempDir,
        backend: MockBackend,
    }

    impl Fixture {
        fn new() -> Self {
            Self {
                home: tempfile::tempdir().unwrap(),
                backend: MockBackend::with_identity("team-1", "actor-1"),
            }
        }

        fn layout(&self) -> PublishLayout {
            PublishLayout {
                skills_root: self.home.path().join("skills"),
                cache_root: self.home.path().join("cache"),
                home: self.home.path().to_path_buf(),
            }
        }

        fn request(&self, dir: &Path) -> PublishRequest {
            PublishRequest {
                slug: "wecomapi-customer".into(),
                from_dir: dir.to_path_buf(),
                display_name: Some("WeCom customers".into()),
                summary: "Look up WeCom customers".into(),
                category: "integration".into(),
                when_to_use: "when asked about a customer".into(),
                when_not_to_use: String::new(),
                changelog: String::new(),
                requires: Some(vec!["curl".into()]),
            }
        }
    }

    #[test]
    fn retire_keeps_a_deliberately_different_publishable_name() {
        assert!(should_retire_personal_on_share(
            "wecomapi-customer",
            "wecomapi-customer"
        ));
        assert!(!should_retire_personal_on_share(
            "other-skill",
            "wecomapi-customer"
        ));
        assert!(should_retire_personal_on_share(
            "My Skill",
            "wecomapi-customer"
        ));
    }

    #[test]
    fn a_missing_registry_skill_names_the_publish_command() {
        let message = unpublished_team_skill_message("wecomapi-customer");
        assert!(message.contains("not found in registry"));
        assert!(message.contains(
            "amuxd skill team publish wecomapi-customer --from-dir <personal skill directory> --summary <text>"
        ));
    }

    #[tokio::test]
    async fn publish_uploads_then_installs_like_desktop_share() {
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "wecomapi-customer");
        std::fs::write(dir.join("logo.png"), [0xff, 0xfe, 0x00]).unwrap();
        // OS junk is outside the package index. `.git` is not: desktop Share
        // publishes it unless `.teamcluignore` says otherwise.
        std::fs::write(dir.join(".DS_Store"), "finder").unwrap();

        let outcome =
            publish_personal_skill(&fix.backend, "team-1", fix.request(&dir), fix.layout())
                .await
                .unwrap();

        assert!(!outcome.resumed);
        assert_eq!(outcome.version, 1);
        assert_eq!(outcome.skill.slug, "wecomapi-customer");
        assert!(outcome.skill.installed);
        assert!(outcome.retired_path.is_some());
        assert!(!dir.exists(), "the personal folder was moved aside");

        let state = fix.backend.state();
        assert_eq!(
            state.skill_publish_events,
            vec!["prepare", "complete", "create", "install"]
        );
        let body = &state.created_team_skills[0].1;
        assert_eq!(body["slug"], "wecomapi-customer");
        assert_eq!(body["displayName"], "WeCom customers");
        assert_eq!(body["summary"], "Look up WeCom customers");
        assert_eq!(body["category"], "integration");
        assert_eq!(body["whenToUse"], "when asked about a customer");
        assert_eq!(body["whenNotToUse"], "");
        assert_eq!(body["changelog"], DEFAULT_CHANGELOG);
        assert_eq!(body["requires"], serde_json::json!(["curl"]));
        let hash = body["contentHash"].as_str().unwrap();
        assert_eq!(hash.len(), 64);
        assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(body["size"].as_u64().unwrap() > 0);
        assert!(state.skill_blob_prepares[0].1 == hash);
        drop(state);

        let installed = fix.home.path().join("skills/wecomapi-customer");
        assert_eq!(
            std::fs::read(installed.join("logo.png")).unwrap(),
            [0xff, 0xfe, 0x00]
        );
        assert!(!installed.join(".DS_Store").exists());
        let skill_md = std::fs::read_to_string(installed.join("SKILL.md")).unwrap();
        assert!(skill_md.contains("name: wecomapi-customer"));
        assert!(skill_md.contains("source: team"));
        let origin = read_origin(&installed).unwrap();
        assert_eq!(origin.registry, SOURCE_TEAM);
        assert_eq!(origin.installed_version, "1");
        assert_eq!(origin.team_id.as_deref(), Some("team-1"));
        let cache = read_origin(&fix.home.path().join("cache/wecomapi-customer")).unwrap();
        assert_eq!(cache.installed_version, "1");
        let lock: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(fix.home.path().join(".clawhub/lock.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(lock["skills"]["wecomapi-customer"]["source"], "team");
    }

    #[tokio::test]
    async fn a_taken_slug_is_refused_before_upload() {
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "wecomapi-customer");
        fix.backend.state().team_skills.insert(
            "team-1".into(),
            vec![TeamSkillRow {
                slug: "wecomapi-customer".into(),
                created_by: Some("someone-else".into()),
                latest_version: 3,
                ..Default::default()
            }],
        );
        let err = publish_personal_skill(&fix.backend, "team-1", fix.request(&dir), fix.layout())
            .await
            .unwrap_err();
        assert!(matches!(err, PublishError::Conflict(_)));
        assert!(err
            .message()
            .contains("amuxd skill team install wecomapi-customer --version 3"));
        assert!(fix.backend.state().skill_blob_prepares.is_empty());
    }

    #[tokio::test]
    async fn an_installed_skill_points_at_draft_push() {
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "wecomapi-customer");
        fix.backend.state().team_skills.insert(
            "team-1".into(),
            vec![TeamSkillRow {
                slug: "wecomapi-customer".into(),
                created_by: Some("actor-1".into()),
                latest_version: 1,
                installed: true,
                ..Default::default()
            }],
        );
        let err = publish_personal_skill(&fix.backend, "team-1", fix.request(&dir), fix.layout())
            .await
            .unwrap_err();
        assert!(err.message().contains("amuxd skill team draft push"));
        assert!(fix.backend.state().skill_publish_events.is_empty());
    }

    #[tokio::test]
    async fn a_forbidden_member_check_stops_before_upload() {
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "wecomapi-customer");
        fix.backend.state().skill_publish_forbidden = Some("not a member of this team".into());
        let err = publish_personal_skill(&fix.backend, "team-1", fix.request(&dir), fix.layout())
            .await
            .unwrap_err();
        assert!(matches!(err, PublishError::Forbidden(_)));
        assert!(err.message().contains("not a member"));
        assert!(fix.backend.state().created_team_skills.is_empty());
        assert!(fix.backend.state().skill_blob_completes.is_empty());
    }

    #[tokio::test]
    async fn resume_skips_upload_and_installs_v1() {
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "wecomapi-customer");
        fix.backend.state().team_skills.insert(
            "team-1".into(),
            vec![TeamSkillRow {
                slug: "wecomapi-customer".into(),
                summary: "already published".into(),
                category: "integration".into(),
                owner_actor_id: Some("actor-1".into()),
                created_by: Some("actor-1".into()),
                latest_version: 1,
                installed: false,
                ..Default::default()
            }],
        );
        let outcome =
            publish_personal_skill(&fix.backend, "team-1", fix.request(&dir), fix.layout())
                .await
                .unwrap();
        assert!(outcome.resumed);
        assert!(outcome.content_hash.is_none());
        assert_eq!(fix.backend.state().skill_publish_events, vec!["install"]);
        let skill_md =
            std::fs::read_to_string(fix.home.path().join("skills/wecomapi-customer/SKILL.md"))
                .unwrap();
        assert!(skill_md.contains("already published"));
    }

    #[tokio::test]
    async fn server_conflict_after_upload_does_not_install() {
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "wecomapi-customer");
        fix.backend.state().team_skill_create_error = Some((
            "conflict".into(),
            "a skill named wecomapi-customer already exists in this team".into(),
        ));
        let err = publish_personal_skill(&fix.backend, "team-1", fix.request(&dir), fix.layout())
            .await
            .unwrap_err();
        assert!(matches!(err, PublishError::Conflict(_)));
        let events = fix.backend.state().skill_publish_events.clone();
        assert_eq!(events, vec!["prepare", "complete", "create"]);
        assert!(!fix.home.path().join("skills/wecomapi-customer").exists());
    }

    #[tokio::test]
    async fn a_failed_upload_does_not_create_the_row() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "wecomapi-customer");
        {
            let mut state = fix.backend.state();
            state.skill_blob_requires_upload = true;
            state.skill_blob_put_url = Some(format!("http://{addr}/blob"));
        }
        let err = publish_personal_skill(&fix.backend, "team-1", fix.request(&dir), fix.layout())
            .await
            .unwrap_err();
        assert!(matches!(err, PublishError::Upstream(_)));
        assert!(err.message().contains("skill blob PUT failed"));
        assert_eq!(fix.backend.state().skill_publish_events, vec!["prepare"]);
    }

    #[tokio::test]
    async fn put_sends_the_zip_with_the_desktop_upsert_header() {
        let hit = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = hit.clone();
        let app = axum::Router::new().route(
            "/blob",
            axum::routing::put(
                move |headers: axum::http::HeaderMap, body: axum::body::Bytes| {
                    let flag = flag.clone();
                    async move {
                        assert_eq!(
                            headers.get("x-upsert").and_then(|v| v.to_str().ok()),
                            Some("true")
                        );
                        assert!(!body.is_empty());
                        flag.store(true, std::sync::atomic::Ordering::SeqCst);
                        axum::http::StatusCode::OK
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "wecomapi-customer");
        {
            let mut state = fix.backend.state();
            state.skill_blob_requires_upload = true;
            state.skill_blob_put_url = Some(format!("http://{addr}/blob"));
        }
        publish_personal_skill(&fix.backend, "team-1", fix.request(&dir), fix.layout())
            .await
            .unwrap();
        assert!(hit.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test]
    async fn validation_matches_the_share_form() {
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "wecomapi-customer");

        let mut bad_slug = fix.request(&dir);
        bad_slug.slug = "con".into();
        let err = publish_personal_skill(&fix.backend, "team-1", bad_slug, fix.layout())
            .await
            .unwrap_err();
        assert!(err.message().contains("reserved on Windows"));

        let mut bad_summary = fix.request(&dir);
        bad_summary.summary = "x".repeat(201);
        let err = publish_personal_skill(&fix.backend, "team-1", bad_summary, fix.layout())
            .await
            .unwrap_err();
        assert!(err.message().contains("200 characters"));

        let mut bad_category = fix.request(&dir);
        bad_category.category = "games".into();
        let err = publish_personal_skill(&fix.backend, "team-1", bad_category, fix.layout())
            .await
            .unwrap_err();
        assert!(err.message().contains("category must be one of"));

        let mut missing = fix.request(&dir);
        missing.from_dir = fix.home.path().join("nope");
        let err = publish_personal_skill(&fix.backend, "team-1", missing, fix.layout())
            .await
            .unwrap_err();
        assert!(err.message().contains("Skill directory not found"));
        assert!(fix.backend.state().skill_publish_events.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_symlink_is_refused_before_upload() {
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "wecomapi-customer");
        std::os::unix::fs::symlink("SKILL.md", dir.join("link.md")).unwrap();
        let err = publish_personal_skill(&fix.backend, "team-1", fix.request(&dir), fix.layout())
            .await
            .unwrap_err();
        assert!(err.message().contains("unpublishable paths"));
        assert!(fix.backend.state().skill_blob_prepares.is_empty());
    }

    #[tokio::test]
    async fn a_different_publishable_folder_is_not_retired() {
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/other-skill");
        write_skill(&dir, "other-skill");
        let mut request = fix.request(&dir);
        request.slug = "wecomapi-customer".into();
        let outcome = publish_personal_skill(&fix.backend, "team-1", request, fix.layout())
            .await
            .unwrap();
        assert!(outcome.retired_path.is_none());
        assert!(dir.join("SKILL.md").is_file());
    }

    #[tokio::test]
    async fn display_name_falls_back_to_the_skill_md_name() {
        let fix = Fixture::new();
        let dir = fix.home.path().join("personal/wecomapi-customer");
        write_skill(&dir, "Customer lookup");
        let mut request = fix.request(&dir);
        request.display_name = None;
        publish_personal_skill(&fix.backend, "team-1", request, fix.layout())
            .await
            .unwrap();
        assert_eq!(
            fix.backend.state().created_team_skills[0].1["displayName"],
            "Customer lookup"
        );
    }
}
