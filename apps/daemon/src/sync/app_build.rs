//! Build an app workspace into a deployable artifact zip.
//!
//! The async presigned-URL upload lives in the HTTP handler (reqwest is async);
//! this module stays sync so it can run inside `spawn_blocking`.

use crate::process_util::CommandNoWindow;
use crate::sync::app_git::{self, SshEnv};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Output};
use std::time::Duration;

/// OSS object key for an app's built code artifact.
pub fn oss_object_key(app_id: &str) -> String {
    format!("apps/{app_id}/code.zip")
}

/// English messages the HTTP layer maps to user-facing copy.
pub const ERR_OUTPUT_MISSING: &str = "build output missing in .output/";
pub const ERR_ARTIFACT_TOO_LARGE: &str = "artifact exceeds 50 MiB limit";
/// The app has no code to build. `pnpm install` reports it as
/// `ERR_PNPM_NO_PKG_MANIFEST`, which is accurate and says nothing a user can
/// act on; the desktop turns this marker into the two things they can do.
pub const ERR_NO_PACKAGE_JSON: &str = "the app's folder has no package.json to build";
pub const ERR_NO_PYTHON_PROJECT: &str =
    "the app declares build.kind \"python\" but has no requirements.txt, pyproject.toml, or build output";
pub const ERR_NO_GO_MOD: &str = "the app declares build.kind \"go\" but has no go.mod";
pub const ERR_NO_JAVA_BUILD: &str =
    "the app declares build.kind \"java\" but has no pom.xml, build.gradle, or build.gradle.kts";
pub const ERR_LOCKFILE_MISMATCH: &str =
    "lockfile out of sync with package.json; commit updated pnpm-lock.yaml";
pub const ERR_INSTALL_TIMEOUT: &str = "pnpm install timed out after 10 minutes";
pub const ERR_BUILD_TIMEOUT: &str = "pnpm build timed out after 10 minutes";
pub const ERR_BUILD_COMMAND_TIMEOUT: &str = "build command timed out after 10 minutes";
/// pnpm could not be started at all. Distinct from every failure above, which
/// are pnpm's own: this one is a fact about the machine, and on Windows it used
/// to surface as a bare "the system cannot find the file specified" with no
/// mention of pnpm in it.
pub const ERR_NO_PNPM: &str =
    "pnpm is not installed or not on PATH; an app with a package.json is built with it on this machine";
/// Container-build markers. Each names the one thing the user can do about it:
/// every one of these is a fact about their machine, not about the app.
pub const ERR_NO_DOCKER: &str =
    "Docker is not installed or not on PATH; a container app is built with it on this machine";
pub const ERR_DOCKER_NOT_RUNNING: &str = "Docker is installed but not running; start it and retry";
pub const ERR_NO_BUILDX: &str =
    "this Docker has no buildx; a container app is cross-built for linux/amd64 with it";
pub const ERR_NO_DOCKERFILE: &str =
    "the app declares build.kind \"container\" but has no Dockerfile";
pub const ERR_IMAGE_BUILD_TIMEOUT: &str = "docker build timed out after 30 minutes";
pub const ERR_IMAGE_PUSH_TIMEOUT: &str = "docker push timed out after 15 minutes";
pub const ERR_IMAGE_PUSH_DENIED: &str =
    "the registry refused the push; the deployment's registry credentials may have expired — retry deploy";
/// A container app reached the daemon without a registry to push to. The
/// control plane decides which handle a deploy gets, so this is a bug there
/// rather than anything the user can fix — but it must not read as a build
/// failure in their app.
pub const ERR_NO_PUSH_TARGET: &str =
    "this deploy supplied no image registry, and the app declares build.kind \"container\"";

/// Cap on the command output carried in a failure message.
///
/// Uncapped it was the whole of a failing `pnpm build`'s log, in an HTTP 500
/// body and the desktop console. The tail is the useful end: pnpm's `ERR_PNPM_*`
/// line is the whole of a failed install, and a build tool's own error is the
/// last thing it prints before it gives up.
const MAX_FAILURE_OUTPUT: usize = 2000;

const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const BUILD_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Longer than the node build's, because the image is cross-built: Function
/// Compute runs x86_64 only, and the machines these apps are written on are
/// mostly arm64, so every RUN line goes through emulation. Measured on a
/// two-stage Flask + Vite app on an M-series Mac with a cold cache: 1m55s.
const IMAGE_BUILD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const IMAGE_PUSH_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// The one architecture Function Compute runs. Not a preference: the FC 3.0
/// API has no architecture field at all, so an arm64 image is accepted by the
/// registry and then fails to start with an exec-format error.
const FC_PLATFORM: &str = "linux/amd64";
/// Align with Phase 1 FC code-package budget documented in the Gitea design spec.
pub const MAX_ARTIFACT_BYTES: usize = 50 * 1024 * 1024;

/// Git context for a deploy build (fetch + checkout of the deployed commit).
///
/// Absent for an app imported from an external remote: this deployment holds
/// no credential for it, so its build is of the workdir as it sits.
pub struct BuildGitContext<'a> {
    /// The app being built. Used to re-point the checkout at the
    /// `amuxd git-ssh` shim, which bakes in the amuxd path.
    pub app_id: &'a str,
    pub commit_sha: &'a str,
    pub remote_url: &'a str,
    pub deploy_key_pem: &'a str,
    pub http_url: Option<&'a str>,
    pub pin: Option<&'a SourcePin>,
}

/// Recursively zip `dir` into in-memory deflate bytes, with paths relative to `dir`.
pub fn zip_dir(dir: &Path) -> anyhow::Result<Vec<u8>> {
    let buf = std::io::Cursor::new(Vec::new());
    let mut zip = zip::ZipWriter::new(buf);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    let mut excluded = vec![".git".to_string()];
    excluded.extend(app_git::runtime_exclude_entries(
        &teamclu_runtime_env::brand_short_name_from_env(),
    ));
    let excluded: Vec<_> = excluded
        .iter()
        .map(|entry| Path::new(entry.trim_end_matches('/')))
        .collect();
    for entry in walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_entry(|entry| {
            let Ok(relative) = entry.path().strip_prefix(dir) else {
                return false;
            };
            relative.as_os_str().is_empty()
                || !excluded
                    .iter()
                    .any(|excluded| relative == *excluded || relative.starts_with(excluded))
        })
    {
        let entry = entry?;
        let path = entry.path();
        if path.is_file() {
            let rel = path.strip_prefix(dir)?.to_string_lossy().replace('\\', "/");
            zip.start_file(rel, opts)?;
            let bytes = std::fs::read(path)?;
            zip.write_all(&bytes)?;
        }
    }
    let cursor = zip.finish()?;
    Ok(cursor.into_inner())
}

fn output_dir_has_files(dir: &Path) -> bool {
    walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_map(Result::ok)
        .any(|e| e.path().is_file())
}

/// Metadata the selected daemon checked before an archive can be uploaded.
/// `unknown` is deliberately distinct from compatibility with FC.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVerification {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    pub status: &'static str,
    pub target: &'static str,
    pub host_os: String,
    pub host_arch: String,
    pub unknown_files: Vec<String>,
}

fn binary_target(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x7fELF") && bytes.len() >= 20 {
        if bytes[4] != 2 || ![0, 3].contains(&bytes[7]) {
            return None;
        }
        return match (bytes[5], &bytes[18..20]) {
            (1, [62, 0]) | (2, [0, 62]) => Some("Linux/x86_64"),
            (1, [183, 0]) | (2, [0, 183]) => Some("Linux/aarch64"),
            _ => None,
        };
    }
    if bytes.starts_with(b"MZ") {
        return Some("Windows");
    }
    if bytes.starts_with(&[0xcf, 0xfa, 0xed, 0xfe])
        || bytes.starts_with(&[0xfe, 0xed, 0xfa, 0xcf])
        || bytes.starts_with(&[0xca, 0xfe, 0xba, 0xbe])
    {
        return Some("macOS");
    }
    None
}

fn native_candidate(path: &str) -> bool {
    let extension = Path::new(path)
        .extension()
        .and_then(|part| part.to_str())
        .unwrap_or_default();
    ["so", "dylib", "dll", "node", "pyd", "exe", "a"].contains(&extension) || path.contains(".so.")
}

fn archive_candidate(path: &str) -> bool {
    let extension = Path::new(path)
        .extension()
        .and_then(|part| part.to_str())
        .unwrap_or_default();
    ["jar", "zip", "war", "ear", "whl", "egg"].contains(&extension)
}

fn zip_magic(bytes: &[u8]) -> bool {
    bytes.starts_with(b"PK\x03\x04")
        || bytes.starts_with(b"PK\x05\x06")
        || bytes.starts_with(b"PK\x07\x08")
}

fn opaque_archive_candidate(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [
        ".tar", ".tar.gz", ".tgz", ".gz", ".tar.bz2", ".tbz2", ".bz2", ".tar.xz", ".txz", ".xz",
        ".tar.zst", ".tzst", ".zst", ".7z",
    ]
    .iter()
    .any(|suffix| lower.ends_with(suffix))
}

fn opaque_archive_magic(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x1f\x8b") // gzip
        || bytes.starts_with(b"BZh") // bzip2
        || bytes.starts_with(b"\xfd7zXZ\0") // xz
        || bytes.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) // zstd
        || bytes.starts_with(&[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) // 7z
        || bytes.get(257..262) == Some(&b"ustar"[..]) // tar
}

fn read_prefix(reader: &mut impl Read) -> std::io::Result<([u8; 512], usize)> {
    let mut bytes = [0; 512];
    let mut count = 0;
    while count < bytes.len() {
        let read = reader.read(&mut bytes[count..])?;
        if read == 0 {
            break;
        }
        count += read;
    }
    Ok((bytes, count))
}

/// Bound ZIP/JAR inspection so malformed or nested content is unknown, never
/// silently accepted as native-compatible. No member is extracted to disk.
fn inspect_archive(path: &Path, label: &str, unknown: &mut Vec<String>) -> anyhow::Result<()> {
    const MAX_MEMBERS: usize = 4096;
    const MAX_UNCOMPRESSED: u64 = 200 * 1024 * 1024;
    let file = std::fs::File::open(path)?;
    let mut archive = match zip::ZipArchive::new(file) {
        Ok(archive) => archive,
        Err(_) => {
            unknown.push(label.to_string());
            return Ok(());
        }
    };
    if archive.len() > MAX_MEMBERS {
        unknown.push(label.to_string());
        return Ok(());
    }
    let mut total_uncompressed = 0u64;
    let mut total_read = 0u64;
    for index in 0..archive.len() {
        let mut member = match archive.by_index(index) {
            Ok(member) => member,
            Err(_) => {
                unknown.push(label.to_string());
                return Ok(());
            }
        };
        total_uncompressed = total_uncompressed.saturating_add(member.size());
        if total_uncompressed > MAX_UNCOMPRESSED {
            unknown.push(label.to_string());
            return Ok(());
        }
        if member.is_dir() {
            continue;
        }
        let member_name = match member.name() {
            Ok(name) => name.into_owned(),
            Err(_) => {
                unknown.push(label.to_string());
                return Ok(());
            }
        };
        let member_label = format!("{label}!{member_name}");
        if archive_candidate(&member_name) || opaque_archive_candidate(&member_name) {
            unknown.push(member_label);
            continue;
        }
        let (bytes, count) = match read_prefix(&mut member) {
            Ok(result) => result,
            Err(_) => {
                unknown.push(member_label);
                continue;
            }
        };
        if zip_magic(&bytes[..count]) || opaque_archive_magic(&bytes[..count]) {
            unknown.push(member_label);
            continue;
        }
        let target = binary_target(&bytes[..count]);
        if let Some(target) = target.filter(|target| *target != "Linux/x86_64") {
            anyhow::bail!(
                "native artifact {member_label} targets {target}; Function Compute requires Linux/x86_64"
            );
        }
        total_read = total_read.saturating_add(count as u64);
        let remaining = MAX_UNCOMPRESSED
            .saturating_sub(total_read)
            .saturating_add(1);
        let drained = std::io::copy(&mut (&mut member).take(remaining), &mut std::io::sink());
        let Ok(drained) = drained else {
            unknown.push(member_label);
            continue;
        };
        if drained >= remaining {
            unknown.push(member_label);
            continue;
        }
        total_read = total_read.saturating_add(drained);
        match target {
            Some("Linux/x86_64") => {}
            Some(_) => unreachable!(),
            None if native_candidate(&member_name) => unknown.push(member_label),
            None => {}
        }
    }
    Ok(())
}

/// Inspect the declared output and entry plus native artifacts using file
/// headers, independent of the machine on which the build happened.
pub fn verify_artifact(
    output_dir: &Path,
    declaration: &AppDeclaration,
    host_os: &str,
    host_arch: &str,
) -> anyhow::Result<ArtifactVerification> {
    if !output_dir.is_dir() || !output_dir_has_files(output_dir) {
        anyhow::bail!("{ERR_OUTPUT_MISSING}: {}", declaration.build.output);
    }
    let command = declaration.start.command.as_deref().unwrap_or_default();
    let entry = command
        .first()
        .filter(|part| part.starts_with("./"))
        .or_else(|| {
            declaration
                .start
                .args
                .as_deref()
                .unwrap_or_default()
                .iter()
                .find(|part| {
                    !part.starts_with('-')
                        && (part.starts_with("./")
                            || part.ends_with(".js")
                            || part.ends_with(".mjs")
                            || part.ends_with(".py")
                            || part.ends_with(".jar"))
                })
        });
    if let Some(entry) = entry {
        let rel = entry.trim_start_matches("./");
        if !is_inside_workdir(rel) || !output_dir.join(rel).is_file() {
            anyhow::bail!("declared startup entry missing from build output: {entry}");
        }
    }
    let mut unknown_files = if entry.is_some() {
        Vec::new()
    } else {
        vec!["startup entry".to_string()]
    };
    for item in walkdir::WalkDir::new(output_dir) {
        let item = item?;
        if !item.path().is_file() {
            continue;
        }
        let rel = item
            .path()
            .strip_prefix(output_dir)?
            .to_string_lossy()
            .replace('\\', "/");
        if opaque_archive_candidate(&rel) {
            unknown_files.push(rel);
            continue;
        }
        if archive_candidate(&rel) {
            inspect_archive(item.path(), &rel, &mut unknown_files)?;
            continue;
        }
        let is_native = native_candidate(&rel)
            || entry.is_some_and(|value| {
                value.trim_start_matches("./") == rel
                    && command.first().is_some_and(|part| part.starts_with("./"))
            });
        let (bytes, count) = read_prefix(&mut std::fs::File::open(item.path())?)?;
        let bytes = &bytes[..count];
        if opaque_archive_magic(bytes) {
            unknown_files.push(rel);
            continue;
        }
        if zip_magic(bytes) {
            inspect_archive(item.path(), &rel, &mut unknown_files)?;
            continue;
        }
        match binary_target(&bytes) {
            Some("Linux/x86_64") => {}
            Some(target) => anyhow::bail!(
                "native artifact {rel} targets {target}; Function Compute requires Linux/x86_64"
            ),
            None if is_native => unknown_files.push(rel),
            None => {}
        }
    }
    Ok(ArtifactVerification {
        revision: None,
        status: if unknown_files.is_empty() {
            "checked"
        } else {
            "unknown"
        },
        target: "Linux/x86_64",
        host_os: host_os.to_string(),
        host_arch: host_arch.to_string(),
        unknown_files,
    })
}

/// Last `max` bytes of `text`, cut on a char boundary and marked when cut.
fn tail(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut start = text.len() - max;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", &text[start..])
}

/// The failure message for a pnpm command, from **both** of its streams.
///
/// pnpm writes its `ERR_PNPM_*` diagnostics to stdout, not stderr. Reading only
/// stderr made a failed command report whatever happened to be on stderr as the
/// cause — on a machine whose `~/.npmrc` interpolates an unset variable, that is
/// a `${NODE_AUTH_TOKEN}` warning, reported verbatim as the reason a deploy
/// failed while `ERR_PNPM_NO_PKG_MANIFEST` on stdout was thrown away.
fn map_pnpm_failure(cmd: &str, args: &[&str], stdout: &str, stderr: &str) -> String {
    let combined = [stdout.trim(), stderr.trim()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let lower = combined.to_ascii_lowercase();
    // pnpm's own error marker, not the bare word: a normal install prints
    // "Lockfile is up to date, resolution step is skipped", so matching
    // "lockfile" now that stdout is in scope would call every other failure a
    // stale lockfile.
    if args.contains(&"--frozen-lockfile")
        && (lower.contains("err_pnpm_outdated_lockfile") || lower.contains("cannot install with"))
    {
        return ERR_LOCKFILE_MISMATCH.to_string();
    }
    // An empty workdir is the failure a user is most likely to hit and least
    // likely to diagnose: nothing about "no package.json found in
    // /Users/…/apps/<uuid>" says the app was never given any code.
    if lower.contains("err_pnpm_no_pkg_manifest") {
        return ERR_NO_PACKAGE_JSON.to_string();
    }
    format!(
        "{cmd} {:?} failed: {}",
        args,
        tail(&combined, MAX_FAILURE_OUTPUT)
    )
}

/// The program to hand `Command::new` for a build tool.
///
/// Two problems, one answer. On Windows, Rust resolves a bare program name by
/// appending `.exe` and nothing else — it never consults `PATHEXT` — and
/// everything npm ships is a `.cmd` shim: there is no `pnpm.exe`. So
/// `Command::new("pnpm")` cannot start pnpm on a machine where `pnpm --version`
/// works perfectly in a shell, and the deploy died with a bare "the system
/// cannot find the file specified". #1046 established the rule for `npm`/`npx`
/// (`well_known_bin::spawn_name`); this path was simply never taught it.
///
/// The absolute path is preferred over the name because amuxd is usually
/// started by the desktop app rather than a login shell, and the PATH it
/// inherits then is not the user's own. Falling back to the shim name keeps a
/// machine whose PATH we cannot reproduce working exactly as before.
fn build_tool_program(cmd: &str) -> String {
    use crate::runtime::well_known_bin;
    well_known_bin::find_in_path(cmd, None)
        .or_else(|| well_known_bin::find(cmd, &[]))
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| well_known_bin::spawn_name(cmd))
}

/// Scoped app commands must not inherit daemon credentials or user
/// config. Each build has its own home, outside the tree being packaged.
#[derive(Clone, Copy)]
enum BuildEnv<'a> {
    Legacy,
    Scoped(&'a Path),
}

impl BuildEnv<'_> {
    fn command(self, program: &str) -> Command {
        let mut cmd = Command::new(program);
        if let Self::Scoped(home) = self {
            cmd.env_clear()
                .env("PATH", crate::runtime::well_known_bin::augmented_path())
                .env("HOME", home)
                .env("TMPDIR", home)
                .env("LANG", "en_US.UTF-8");
            #[cfg(windows)]
            {
                cmd.env("USERPROFILE", home)
                    .env("TEMP", home)
                    .env("TMP", home);
                for key in ["SystemRoot", "ComSpec", "PATHEXT"] {
                    if let Some(value) = std::env::var_os(key) {
                        cmd.env(key, value);
                    }
                }
            }
        }
        cmd
    }
}

fn run_with_timeout(
    env_policy: BuildEnv<'_>,
    cmd: &str,
    args: &[&str],
    cwd: &Path,
    timeout: Duration,
    timeout_msg: &str,
) -> anyhow::Result<Output> {
    run_with_timeout_env(env_policy, cmd, args, cwd, timeout, timeout_msg, &[])
}

fn run_with_timeout_env(
    env_policy: BuildEnv<'_>,
    cmd: &str,
    args: &[&str],
    cwd: &Path,
    timeout: Duration,
    timeout_msg: &str,
    env: &[(&str, &str)],
) -> anyhow::Result<Output> {
    let mut command = env_policy.command(&build_tool_program(cmd));
    command
        .no_window()
        .args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .envs(env.iter().copied());

    // The spawn, the pipe draining and the kill live in `bounded_proc`: the
    // clone path needs exactly the same thing, and two copies of a poll loop
    // that kills process groups is one copy too many.
    let out = match crate::sync::bounded_proc::run_bounded(command, timeout, timeout_msg) {
        Ok(out) => out,
        Err(e) => {
            // `run_bounded` reports a spawn failure as "could not run <program>"
            // and the io::ErrorKind is gone by here, so match on what it says —
            // the same shape `run_docker` uses one screen down. Without this the
            // user is told the system cannot find a file, and not which.
            if cmd == "pnpm" && format!("{e}").starts_with("could not run ") {
                anyhow::bail!("{ERR_NO_PNPM}");
            }
            return Err(e);
        }
    };
    if !out.status.success() {
        if matches!(env_policy, BuildEnv::Scoped(_)) {
            anyhow::bail!("Scoped build command failed");
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        let msg = if cmd == "pnpm" {
            map_pnpm_failure(cmd, args, &stdout, &stderr)
        } else {
            let combined = [stdout.trim(), stderr.trim()]
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            format!(
                "{cmd} {:?} failed: {}",
                args,
                tail(&combined, MAX_FAILURE_OUTPUT)
            )
        };
        anyhow::bail!("{msg}");
    }
    Ok(out)
}

/// The default command table. Conditional rows are selected by
/// [`run_default_build`]; this pure view keeps the six-kind contract explicit
/// and cheaply testable.
pub fn default_build_plan(kind: &str) -> Option<&'static [&'static str]> {
    match kind {
        "node" => Some(&["pnpm install --frozen-lockfile", "pnpm build"]),
        "python" => Some(&["pip install -r requirements.txt -t <output> (when present)"]),
        "go" => Some(&["CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o <output>/main ."]),
        "php" => Some(&["composer install --no-dev (when composer.json is present)"]),
        "java" => Some(&[
            "./mvnw package or mvn package",
            "./gradlew build or gradle build",
        ]),
        "container" => Some(&["docker buildx build", "docker push"]),
        _ => None,
    }
}

fn run_shell_override(
    env_policy: BuildEnv<'_>,
    command: &str,
    workdir: &Path,
    image: Option<&str>,
) -> anyhow::Result<()> {
    let image_env = image.map(|value| [("TEAMCLU_IMAGE", value)]);
    run_with_timeout_env(
        env_policy,
        "sh",
        &["-c", command],
        workdir,
        BUILD_TIMEOUT,
        ERR_BUILD_COMMAND_TIMEOUT,
        image_env.as_ref().map_or(&[], |env| env.as_slice()),
    )
    .map(|_| ())
}

fn run_default_build(
    env_policy: BuildEnv<'_>,
    kind: &str,
    output: &str,
    workdir: &Path,
) -> anyhow::Result<()> {
    match kind {
        "node" => {
            run_with_timeout(
                env_policy,
                "pnpm",
                &["install", "--frozen-lockfile"],
                workdir,
                INSTALL_TIMEOUT,
                ERR_INSTALL_TIMEOUT,
            )?;
            run_with_timeout(
                env_policy,
                "pnpm",
                &["build"],
                workdir,
                BUILD_TIMEOUT,
                ERR_BUILD_TIMEOUT,
            )?;
        }
        "python" => {
            if workdir.join("requirements.txt").is_file() {
                run_with_timeout(
                    env_policy,
                    "pip",
                    &["install", "-r", "requirements.txt", "-t", output],
                    workdir,
                    INSTALL_TIMEOUT,
                    ERR_INSTALL_TIMEOUT,
                )?;
            }
        }
        "go" => {
            std::fs::create_dir_all(workdir.join(output))?;
            let output_main = format!("{output}/main");
            let mut command = env_policy.command(&build_tool_program("go"));
            command
                .no_window()
                .args(["build", "-o", &output_main, "."])
                .current_dir(workdir)
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("CGO_ENABLED", "0")
                .env("GOOS", "linux")
                .env("GOARCH", "amd64");
            let out = crate::sync::bounded_proc::run_bounded(
                command,
                BUILD_TIMEOUT,
                ERR_BUILD_COMMAND_TIMEOUT,
            )?;
            if !out.status.success() {
                if matches!(env_policy, BuildEnv::Scoped(_)) {
                    anyhow::bail!("Scoped Go build failed");
                }
                let combined = [
                    String::from_utf8_lossy(&out.stdout).trim().to_string(),
                    String::from_utf8_lossy(&out.stderr).trim().to_string(),
                ]
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
                anyhow::bail!("go build failed: {}", tail(&combined, MAX_FAILURE_OUTPUT));
            }
        }
        "php" => {
            if workdir.join("composer.json").is_file() {
                run_with_timeout(
                    env_policy,
                    "composer",
                    &["install", "--no-dev"],
                    workdir,
                    INSTALL_TIMEOUT,
                    ERR_INSTALL_TIMEOUT,
                )?;
            }
        }
        "java" => {
            if workdir.join("pom.xml").is_file() {
                if workdir.join("mvnw").is_file() {
                    run_with_timeout(
                        env_policy,
                        "./mvnw",
                        &["package"],
                        workdir,
                        BUILD_TIMEOUT,
                        ERR_BUILD_COMMAND_TIMEOUT,
                    )?;
                } else {
                    run_with_timeout(
                        env_policy,
                        "mvn",
                        &["package"],
                        workdir,
                        BUILD_TIMEOUT,
                        ERR_BUILD_COMMAND_TIMEOUT,
                    )?;
                }
            } else if workdir.join("gradlew").is_file() {
                run_with_timeout(
                    env_policy,
                    "./gradlew",
                    &["build"],
                    workdir,
                    BUILD_TIMEOUT,
                    ERR_BUILD_COMMAND_TIMEOUT,
                )?;
            } else {
                run_with_timeout(
                    env_policy,
                    "gradle",
                    &["build"],
                    workdir,
                    BUILD_TIMEOUT,
                    ERR_BUILD_COMMAND_TIMEOUT,
                )?;
            }
        }
        other => anyhow::bail!("unsupported build.kind {other}"),
    }
    Ok(())
}

/// Prepare the workdir for a deploy build: fetch and verify the exact clean
/// remote HEAD selected at preflight, then check it out.
///
/// Fetch first so the pinned revision is available locally for checkout.
///
/// Returns the full SHA actually built for the response's revision check.
pub fn prepare_git_build(
    workdir: &Path,
    git: &BuildGitContext<'_>,
) -> anyhow::Result<Option<String>> {
    if git.pin.is_some() {
        verify_git_build_revision(workdir, git)?;
        return Ok(Some(git.commit_sha.to_string()));
    }
    app_git::check_build_origin(
        workdir,
        &[git.remote_url, git.http_url.unwrap_or(git.remote_url)],
    )?;
    app_git::init_if_needed(workdir)?;
    // Re-stamped on every deploy so the shim path survives an amuxd upgrade
    // that moves the binary. Cheap, idempotent, and the only self-healing this
    // needs for a checkout that deploys at all.
    if let Err(e) = app_git::set_repo_ssh_command(workdir, git.app_id) {
        tracing::warn!(app_id = git.app_id, error = %e, "could not refresh core.sshCommand");
    }
    let ssh = SshEnv::from_deploy_key_pem(git.deploy_key_pem)?;
    app_git::set_remote_origin(workdir, git.remote_url, Some(&ssh))?;
    app_git::fetch_origin(workdir, Some(&ssh))?;

    // Exclude the daemon's own runtime files from the cleanliness check.
    if let Err(e) = app_git::ensure_runtime_excludes(workdir) {
        tracing::warn!(app_id = git.app_id, error = %e, "could not write .git/info/exclude");
    }

    // Preflight was bound to a clean checkout at the exact remote HEAD.
    // Publishing pending edits here would change the revision after approval.
    app_git::ensure_exact_remote_head(workdir, None, git.commit_sha, Some(&ssh))?;
    app_git::checkout_fetched_sha(workdir, git.commit_sha)?;
    Ok(Some(git.commit_sha.to_string()))
}

/// Recheck after build commands: they may edit source or the remote may advance.
pub fn verify_git_build_revision(workdir: &Path, git: &BuildGitContext<'_>) -> anyhow::Result<()> {
    if let Some(pin) = git.pin {
        anyhow::ensure!(
            pin.app_id.to_string() == git.app_id
                && pin.commit_sha == git.commit_sha
                && pin.commit_sha.len() == 40,
            "Build pin does not match app revision"
        );
        let local = app_git::environment_checkout(
            workdir,
            &[git.remote_url, git.http_url.unwrap_or(git.remote_url)],
            &pin.branch,
            true,
        )?;
        anyhow::ensure!(
            local["treeSha"] == pin.tree_sha && local["commitSha"] == pin.commit_sha,
            "Checkout differs from confirmed source"
        );
        let ssh = (!git.deploy_key_pem.is_empty())
            .then(|| SshEnv::from_deploy_key_pem(git.deploy_key_pem))
            .transpose()?;
        return app_git::ensure_exact_remote_head(
            workdir,
            Some(&pin.branch),
            git.commit_sha,
            ssh.as_ref(),
        );
    }
    let ssh = SshEnv::from_deploy_key_pem(git.deploy_key_pem)?;
    app_git::ensure_exact_remote_head(workdir, None, git.commit_sha, Some(&ssh))
}

const DEFAULT_OUTPUT: &str = ".output";
const DEFAULT_DOCKERFILE: &str = "Dockerfile";
const DEFAULT_CONTEXT: &str = ".";
const VALID_BUILD_KINDS: &[&str] = &["node", "python", "go", "php", "java", "container"];
const VALID_CODE_FC_RUNTIMES: &[&str] = &[
    "custom",
    "custom.debian10",
    "custom.debian11",
    "custom.debian12",
];
const CONTAINER_FC_RUNTIME: &str = "custom-container";

pub const ERR_LEGACY_MANIFEST: &str = r#"teamclu.app.json uses legacy runtime/entry; replace it with build+start, e.g. {"build":{"kind":"node","output":".output"},"start":{"fcRuntime":"custom.debian10","command":["node"],"args":["server/index.mjs"],"port":9000}}"#;
pub const ERR_MISSING_MANIFEST: &str = r#"teamclu.app.json is required; add e.g. {"build":{"kind":"node","output":".output"},"start":{"fcRuntime":"custom.debian10","command":["node"],"args":["server/index.mjs"],"port":9000}}"#;

fn default_output() -> String {
    DEFAULT_OUTPUT.to_string()
}

/// FC's own default, and what every template listens on.
fn default_port() -> u16 {
    9000
}

fn default_dockerfile() -> String {
    DEFAULT_DOCKERFILE.to_string()
}

fn default_context() -> String {
    DEFAULT_CONTEXT.to_string()
}

/// How the daemon turns an app checkout into an artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppBuildSpec {
    pub kind: String,
    #[serde(default = "default_output")]
    pub output: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default = "default_dockerfile")]
    pub dockerfile: String,
    #[serde(default = "default_context")]
    pub context: String,
}

/// How the control plane starts the built artifact in Function Compute.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStartSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fc_runtime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health_check_path: Option<String>,
    /// 保持在线: keep one instance running so nobody waits for a cold start.
    /// The control plane applies it as the function's minimum instance count
    /// on every deploy; omitted means off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub always_on: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDeclaration {
    pub build: AppBuildSpec,
    pub start: AppStartSpec,
}

/// The declaration file, at the app's root. Named for the brand's config file
/// so it sits beside the app's other TeamClu-owned config rather than inventing
/// a second convention.
const MANIFEST_FILE: &str = "teamclu.app.json";

/// Read and validate the required app declaration. There are deliberately no
/// checkout-derived defaults: missing, malformed, and legacy declarations stop
/// the deploy so the repository remains the single source of truth.
pub fn read_app_declaration(workdir: &Path) -> anyhow::Result<AppDeclaration> {
    let path = workdir.join(MANIFEST_FILE);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            anyhow::bail!("{ERR_MISSING_MANIFEST}")
        }
        Err(e) => anyhow::bail!("could not read {}: {e}", path.display()),
    };
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| anyhow::anyhow!("invalid {MANIFEST_FILE}: {e}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("{MANIFEST_FILE} must be a JSON object with build+start"))?;
    if object.contains_key("runtime") || object.contains_key("entry") {
        anyhow::bail!("{ERR_LEGACY_MANIFEST}");
    }
    if value
        .get("start")
        .and_then(|start| start.get("entry"))
        .is_some()
    {
        anyhow::bail!("{MANIFEST_FILE} start.entry is no longer supported; declare start.fcRuntime, start.command, start.args and start.layers explicitly. Run `amuxd app runtime` for available choices");
    }

    let output_was_omitted = value
        .get("build")
        .and_then(|build| build.get("output"))
        .is_none();
    let port_was_omitted = value
        .get("start")
        .and_then(|start| start.get("port"))
        .is_none();
    let mut declaration: AppDeclaration = serde_json::from_value(value)
        .map_err(|e| anyhow::anyhow!("invalid {MANIFEST_FILE} build+start declaration: {e}"))?;
    declaration.build.kind = declaration.build.kind.trim().to_string();
    if !VALID_BUILD_KINDS.contains(&declaration.build.kind.as_str()) {
        anyhow::bail!(
            "{MANIFEST_FILE} has invalid build.kind {:?}; expected one of {}",
            declaration.build.kind,
            VALID_BUILD_KINDS.join(", ")
        );
    }
    if declaration.build.kind != "container" && port_was_omitted {
        anyhow::bail!("{MANIFEST_FILE} start.port is required for code apps");
    }
    if output_was_omitted {
        declaration.build.output = if declaration.build.kind == "node" {
            ".output".to_string()
        } else {
            ".".to_string()
        };
    }
    let checked: Vec<(&str, &String)> = vec![
        ("build.output", &declaration.build.output),
        ("build.dockerfile", &declaration.build.dockerfile),
        ("build.context", &declaration.build.context),
    ];
    for (name, path) in checked {
        if !is_inside_workdir(path) {
            anyhow::bail!("{MANIFEST_FILE} {name} must stay inside the workdir");
        }
    }
    if declaration.start.port == 0 {
        anyhow::bail!("{MANIFEST_FILE} start.port must be between 1 and 65535");
    }
    declaration.start.fc_runtime = declaration
        .start
        .fc_runtime
        .take()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if declaration.build.kind == "container" {
        if declaration
            .start
            .fc_runtime
            .as_deref()
            .is_some_and(|runtime| runtime != CONTAINER_FC_RUNTIME)
        {
            anyhow::bail!(
                "{MANIFEST_FILE} start.fcRuntime for container must be {CONTAINER_FC_RUNTIME:?} when set"
            );
        }
    } else {
        let runtime = declaration.start.fc_runtime.as_deref().ok_or_else(|| {
            anyhow::anyhow!(
                "{MANIFEST_FILE} code apps require non-empty start.fcRuntime and start.command"
            )
        })?;
        if !VALID_CODE_FC_RUNTIMES.contains(&runtime) {
            anyhow::bail!(
                "{MANIFEST_FILE} has invalid start.fcRuntime {runtime:?}; expected one of {}",
                VALID_CODE_FC_RUNTIMES.join(", ")
            );
        }
        let command_present = declaration.start.command.as_ref().is_some_and(|command| {
            !command.is_empty() && command.iter().all(|part| !part.trim().is_empty())
        });
        if !command_present {
            anyhow::bail!(
                "{MANIFEST_FILE} code apps require non-empty start.fcRuntime and start.command"
            );
        }
        if declaration.start.args.is_none() || declaration.start.layers.is_none() {
            anyhow::bail!("{MANIFEST_FILE} code apps require explicit start.args and start.layers; use [] for none and run `amuxd app runtime` for available choices");
        }
    }
    if declaration
        .start
        .health_check_path
        .as_deref()
        .is_some_and(|path| !path.starts_with('/'))
    {
        anyhow::bail!("{MANIFEST_FILE} start.healthCheckPath must start with '/'");
    }
    Ok(declaration)
}

/// Whether a manifest-declared relative path stays under the workdir.
///
/// The daemon joins these against the checkout and hands them to `docker`, so
/// an absolute path or a `..` segment would build someone else's directory.
fn is_inside_workdir(path: &str) -> bool {
    let p = path.trim();
    // `starts_with('/')` as well as `is_absolute`: a unix-style absolute path
    // is not absolute *on Windows*, and it is still not a path inside the
    // checkout there either.
    !p.is_empty()
        && !p.starts_with('/')
        && !p.starts_with('~')
        && !Path::new(p).is_absolute()
        && !Path::new(p)
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
}

/// Where a container build pushes its image, and how it authenticates.
///
/// Minted per deploy by the control plane, which is the only side holding the
/// registry account. Short-lived, and never logged or put in a command line —
/// see [`push_image`] for why the password reaches `docker` through a config
/// file rather than an argument.
pub struct ImagePushTarget<'a> {
    /// Full reference to push: `<registry>/<namespace>/<repo>:<tag>`. The tag
    /// is the control plane's best guess at the time it minted this; the build
    /// corrects it when it turns out to name the wrong commit, which is what
    /// [`image_tagged_with`] is for.
    pub image: &'a str,
    /// Registry host, as it appears in the reference — the key `docker` looks
    /// its credentials up under.
    pub registry: &'a str,
    pub username: &'a str,
    pub password: &'a str,
}

/// The same repository, tagged with the commit the build actually used.
///
/// The push target is minted before the build runs, from the sha the client
/// read off the forge. But the build publishes whatever the agent left
/// uncommitted first (see [`prepare_git_build`]), and after that HEAD is a
/// commit the minted tag never named. Pushing under it does two wrong things:
/// the image is labelled with a commit it was not built from, and the tag
/// stops being immutable — two deploys off the same forge HEAD carrying
/// different uncommitted work put different bytes on one tag, and Function
/// Compute pulls by tag, so a function that was never redeployed can come back
/// from a cold start running someone else's build.
///
/// Only the tag is rewritten. The registry, namespace and repository stay
/// exactly what the control plane authorised, so this cannot push anywhere it
/// was not given credentials for. `None` leaves the minted reference alone:
/// when it names a digest there is no tag to correct, and a tag the registry
/// would reject is not an improvement on a stale one.
fn image_tagged_with(reference: &str, tag: &str) -> Option<String> {
    if reference.contains('@') || !is_docker_tag(tag) {
        return None;
    }
    // A registry host may carry a port, so the tag separator is the last `:`
    // *after* the last `/` — in `localhost:5000/app` that colon is the port and
    // the reference has no tag at all.
    let repo = match reference.rfind('/') {
        Some(slash) => reference[slash + 1..]
            .rfind(':')
            .map_or(reference, |colon| &reference[..slash + 1 + colon]),
        None => reference.rfind(':').map_or(reference, |c| &reference[..c]),
    };
    Some(format!("{repo}:{tag}"))
}

/// The tag grammar a registry accepts: 1–128 of `[A-Za-z0-9_.-]`, not opening
/// with a separator.
fn is_docker_tag(tag: &str) -> bool {
    (1..=128).contains(&tag.len())
        && tag.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
        && tag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// What a build produced, which is not the same kind of thing for every app.
pub enum BuildProduct {
    /// A zip of the app's output directory, for the presigned OSS upload.
    Archive(Vec<u8>),
    /// An image already in the registry. Nothing is uploaded through the
    /// control plane: the daemon pushed it, and the reference is what the
    /// function is pointed at.
    Image(String),
}

impl BuildProduct {
    /// The archive bytes, for the caller that has an upload to do.
    pub fn archive(self) -> Option<Vec<u8>> {
        match self {
            Self::Archive(bytes) => Some(bytes),
            Self::Image(_) => None,
        }
    }

    /// The pushed image reference, when this build produced one.
    pub fn image(&self) -> Option<&str> {
        match self {
            Self::Image(reference) => Some(reference),
            Self::Archive(_) => None,
        }
    }
}

/// A finished build: the artifact, and the commit it was made from.
pub struct BuildOutput {
    pub product: BuildProduct,
    pub artifact_verification: Option<ArtifactVerification>,
    /// What the app declared about how it is run. Reported so the control plane
    /// can start the function the way the app expects instead of the one way it
    /// used to assume.
    pub declaration: AppDeclaration,
    /// The pinned commit built by a managed Git deployment.
    pub git_commit_sha: Option<String>,
    /// The checkout's `migrations/*.sql` at the revision built, in run order.
    /// Finalize hands them to the Cloud API, which runs them against the app's
    /// database before the new code goes live.
    pub migrations: Vec<super::app_migrations::AppMigration>,
}

/// Build the app, however this app is built.
///
/// When `git` is present the pinned remote commit is fetched and checked out
/// first (see [`prepare_git_build`]). What happens after that is the app's own
/// declaration: `container` builds and pushes an image; the five archive kinds
/// use their row in the build table (or `build.command`) and zip `build.output`.
///
/// The manifest is read **before** the build rather than after. It used to be
/// read only to find the output directory, which a node build has already
/// produced by then; a container app has to be recognised before anything runs
/// `pnpm` at it, or the failure is a missing `package.json` in an app that
/// never had one.
pub fn build_artifact(
    workdir: &Path,
    git: Option<&BuildGitContext<'_>>,
    push: Option<&ImagePushTarget<'_>>,
) -> anyhow::Result<BuildOutput> {
    build_artifact_for_deploy(workdir, git, push, None)
}

/// Deploy builds also bind imported workdirs to their preflight content digest.
pub fn build_artifact_for_deploy(
    workdir: &Path,
    git: Option<&BuildGitContext<'_>>,
    push: Option<&ImagePushTarget<'_>>,
    imported_revision: Option<&str>,
) -> anyhow::Result<BuildOutput> {
    build_artifact_with_push(
        BuildEnv::Legacy,
        workdir,
        git,
        push,
        &|dir, target| push_image(BuildEnv::Legacy, dir, target),
        &|path| {
            if let Some(ctx) = git {
                verify_git_build_revision(path, ctx)?;
            }
            if let Some(revision) = imported_revision {
                if app_git::checkout_content_digest(path)? != revision {
                    anyhow::bail!("imported checkout changed during build");
                }
            }
            Ok(())
        },
        &|dir, image| verify_image_platform(BuildEnv::Legacy, dir, image),
    )
}

fn build_artifact_with_push(
    env_policy: BuildEnv<'_>,
    workdir: &Path,
    git: Option<&BuildGitContext<'_>>,
    push: Option<&ImagePushTarget<'_>>,
    publish: &dyn Fn(&Path, &ImagePushTarget<'_>) -> anyhow::Result<String>,
    verify_source: &dyn Fn(&Path) -> anyhow::Result<()>,
    verify_image: &dyn Fn(&Path, &str) -> anyhow::Result<ArtifactVerification>,
) -> anyhow::Result<BuildOutput> {
    let mut git_commit_sha = None;
    if let Some(ctx) = git {
        git_commit_sha = prepare_git_build(workdir, ctx)?;
    }
    let declaration = read_app_declaration(workdir)?;
    // Read now, off the revision just checked out, so a bad migrations/ folder
    // fails before minutes of build rather than after.
    let migrations = super::app_migrations::read_app_migrations(workdir)?;
    let build_override = declaration
        .build
        .command
        .as_deref()
        .map(str::trim)
        .filter(|command| !command.is_empty());
    if declaration.build.kind == "container" {
        let minted = push.ok_or_else(|| anyhow::anyhow!("{ERR_NO_PUSH_TARGET}"))?;
        // `git_commit_sha` is set only when the build published work the client
        // did not know about, which is exactly when the minted tag is stale.
        // Nothing to correct otherwise — the tag already names this commit.
        let corrected = git_commit_sha
            .as_deref()
            .and_then(|sha| image_tagged_with(minted.image, sha));
        let target = ImagePushTarget {
            image: corrected.as_deref().unwrap_or(minted.image),
            registry: minted.registry,
            username: minted.username,
            password: minted.password,
        };
        if let Some(command) = build_override {
            // For containers the override must build and tag
            // `$TEAMCLU_IMAGE`; pushing remains daemon-owned so registry
            // credentials stay out of the app command and the user's Docker
            // config.
            run_shell_override(env_policy, command, workdir, Some(target.image))?;
        } else {
            build_image(env_policy, workdir, &declaration.build, &target)?;
        }
        verify_source(workdir)?;
        let artifact_verification = verify_image(workdir, target.image)?;
        let pushed_image = publish(workdir, &target)?;
        return Ok(BuildOutput {
            product: BuildProduct::Image(pushed_image),
            artifact_verification: Some(artifact_verification),
            git_commit_sha,
            declaration,
            migrations,
        });
    }

    let output_dir = workdir.join(&declaration.build.output);
    if let Some(command) = build_override {
        // An override is the complete build, not an extra post-build step.
        run_shell_override(env_policy, command, workdir, None)?;
    } else {
        match declaration.build.kind.as_str() {
            "node" if !workdir.join("package.json").is_file() => {
                anyhow::bail!("{ERR_NO_PACKAGE_JSON}")
            }
            "python"
                if !workdir.join("requirements.txt").is_file()
                    && !workdir.join("pyproject.toml").is_file()
                    && (!output_dir.is_dir() || !output_dir_has_files(&output_dir)) =>
            {
                anyhow::bail!("{ERR_NO_PYTHON_PROJECT}")
            }
            "go" if !workdir.join("go.mod").is_file() => anyhow::bail!("{ERR_NO_GO_MOD}"),
            "java"
                if !workdir.join("pom.xml").is_file()
                    && !workdir.join("build.gradle").is_file()
                    && !workdir.join("build.gradle.kts").is_file() =>
            {
                anyhow::bail!("{ERR_NO_JAVA_BUILD}")
            }
            _ => {}
        }
        run_default_build(
            env_policy,
            &declaration.build.kind,
            &declaration.build.output,
            workdir,
        )?;
    }

    if !output_dir.is_dir() || !output_dir_has_files(&output_dir) {
        // Name what was looked for. The message used to say only ".output/",
        // which is unhelpful precisely when an app builds somewhere else — the
        // case this whole manifest exists for.
        anyhow::bail!("{ERR_OUTPUT_MISSING}: {}", declaration.build.output);
    }

    verify_source(workdir)?;
    let artifact_verification = verify_artifact(
        &output_dir,
        &declaration,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )?;

    let bytes = zip_dir(&output_dir)?;
    if bytes.is_empty() {
        anyhow::bail!("{ERR_OUTPUT_MISSING}");
    }
    if bytes.len() > MAX_ARTIFACT_BYTES {
        anyhow::bail!("{ERR_ARTIFACT_TOO_LARGE}");
    }
    Ok(BuildOutput {
        product: BuildProduct::Archive(bytes),
        artifact_verification: Some(artifact_verification),
        git_commit_sha,
        declaration,
        migrations,
    })
}

fn image_platform_result(platform: Option<&str>) -> anyhow::Result<ArtifactVerification> {
    let platform = platform.map(str::trim);
    if let Some(platform) = platform.filter(|p| !p.is_empty() && *p != FC_PLATFORM) {
        anyhow::bail!("container image targets {platform}; Function Compute requires Linux/x86_64 (linux/amd64)");
    }
    Ok(ArtifactVerification {
        revision: None,
        status: if platform == Some(FC_PLATFORM) {
            "checked"
        } else {
            "unknown"
        },
        target: "Linux/x86_64",
        host_os: std::env::consts::OS.to_string(),
        host_arch: std::env::consts::ARCH.to_string(),
        unknown_files: if platform == Some(FC_PLATFORM) {
            vec![]
        } else {
            vec!["container image platform".into()]
        },
    })
}

/// Inspect the local image after build and before the registry push. An
/// unavailable inspection cannot establish compatibility and stays unknown.
fn verify_image_platform(
    env_policy: BuildEnv<'_>,
    workdir: &Path,
    image: &str,
) -> anyhow::Result<ArtifactVerification> {
    let inspected = run_docker(
        env_policy,
        &[
            "image",
            "inspect",
            "--format",
            "{{.Os}}/{{.Architecture}}",
            image,
        ],
        workdir,
        None,
        BUILD_TIMEOUT,
        ERR_BUILD_TIMEOUT,
    );
    match inspected {
        Ok(output) => image_platform_result(Some(&String::from_utf8_lossy(&output.stdout))),
        Err(_) => image_platform_result(None),
    }
}

/// Cross-build the app's image for Function Compute and push it.
///
/// Two commands rather than `buildx --push`: the build wants the machine's own
/// builder and layer cache (an emulated build with a cold cache is minutes),
/// and the push wants credentials the machine must not keep. Splitting them
/// lets each have what it needs — see [`push_image`].
fn build_image(
    env_policy: BuildEnv<'_>,
    workdir: &Path,
    build: &AppBuildSpec,
    target: &ImagePushTarget<'_>,
) -> anyhow::Result<()> {
    let dockerfile = workdir.join(&build.dockerfile);
    if !dockerfile.is_file() {
        anyhow::bail!("{ERR_NO_DOCKERFILE}: {}", build.dockerfile);
    }
    run_docker(
        env_policy,
        &build_image_args(build, target),
        workdir,
        None,
        IMAGE_BUILD_TIMEOUT,
        ERR_IMAGE_BUILD_TIMEOUT,
    )?;
    Ok(())
}

fn build_image_args<'a>(build: &'a AppBuildSpec, target: &'a ImagePushTarget<'_>) -> [&'a str; 11] {
    [
        "buildx",
        "build",
        "--platform",
        FC_PLATFORM,
        // FC rejects the unknown/unknown OCI index entry created by Buildx provenance.
        "--provenance=false",
        "--file",
        &build.dockerfile,
        "--tag",
        target.image,
        // Into the local image store, which is what `docker push` reads.
        "--load",
        &build.context,
    ]
}

/// Push the built image with credentials that touch nothing of the user's.
///
/// `docker login` would write the registry password into the machine's own
/// `~/.docker/config.json` and leave it there; passing it as an argument would
/// put it in every process listing on the machine for as long as the push runs.
/// So the credentials go into a private config directory, mode 0600, that this
/// function deletes — `docker` reads it because `DOCKER_CONFIG` points there
/// for the push and for nothing else.
///
/// The build deliberately does NOT run under that directory: `buildx` keeps its
/// builder state in the config dir, and an empty one makes it create a fresh
/// builder with no layer cache — turning a two-minute rebuild into the full
/// emulated build every time.
fn push_image(
    env_policy: BuildEnv<'_>,
    workdir: &Path,
    target: &ImagePushTarget<'_>,
) -> anyhow::Result<String> {
    let config_dir = tempfile::Builder::new()
        .prefix("teamclu-registry-")
        .tempdir()
        .map_err(|e| anyhow::anyhow!("could not stage registry credentials: {e}"))?;
    write_registry_config(config_dir.path(), target)?;
    let out = run_docker(
        env_policy,
        &["push", target.image],
        workdir,
        Some(config_dir.path()),
        IMAGE_PUSH_TIMEOUT,
        ERR_IMAGE_PUSH_TIMEOUT,
    );
    // Explicit, so the credentials are gone before the error is propagated
    // rather than whenever the guard happens to drop.
    drop(config_dir);
    let out = out?;
    image_reference_from_push(
        target.image,
        &format!(
            "{}\n{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        ),
    )
}

/// Docker reports the registry's manifest digest after push. Finalize with
/// that immutable reference so FC can prove it pulled this exact build.
fn image_reference_from_push(image: &str, output: &str) -> anyhow::Result<String> {
    let digest = output
        .lines()
        .find_map(|line| {
            let (_, digest) = line.split_once("digest: ")?;
            let token = digest.split_whitespace().next()?;
            let hash = token.strip_prefix("sha256:")?;
            (hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(token)
        })
        .ok_or_else(|| anyhow::anyhow!("docker push returned no manifest digest"))?;
    let repository = image
        .rfind('/')
        .and_then(|slash| image[slash + 1..].find(':').map(|colon| slash + 1 + colon))
        .or_else(|| image.find('@'))
        .map_or(image, |end| &image[..end]);
    Ok(format!("{repository}@{digest}"))
}

fn write_registry_config(dir: &Path, target: &ImagePushTarget<'_>) -> anyhow::Result<()> {
    use base64::Engine as _;
    let auth = base64::engine::general_purpose::STANDARD
        .encode(format!("{}:{}", target.username, target.password));
    let config = serde_json::json!({
        "auths": { target.registry: { "auth": auth } }
    });
    let path = dir.join("config.json");
    let mut file = std::fs::File::create(&path)
        .map_err(|e| anyhow::anyhow!("could not stage registry credentials: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Before the secret is written, not after: between create and chmod the
        // file is world-readable, and that is exactly the window that matters.
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| anyhow::anyhow!("could not protect registry credentials: {e}"))?;
    }
    file.write_all(config.to_string().as_bytes())
        .map_err(|e| anyhow::anyhow!("could not stage registry credentials: {e}"))?;
    Ok(())
}

/// Run one `docker` command, mapping the failures a user can act on.
fn run_docker(
    env_policy: BuildEnv<'_>,
    args: &[&str],
    cwd: &Path,
    config_dir: Option<&Path>,
    timeout: Duration,
    timeout_msg: &str,
) -> anyhow::Result<Output> {
    let mut command = env_policy.command("docker");
    command.no_window().args(args).current_dir(cwd);
    if let Some(dir) = config_dir {
        command.env("DOCKER_CONFIG", dir);
    }
    let out = match crate::sync::bounded_proc::run_bounded(command, timeout, timeout_msg) {
        Ok(out) => out,
        Err(e) => {
            // `run_bounded` reports a spawn failure as "could not run docker".
            // On a machine without Docker that is the whole story, and the
            // io::ErrorKind is gone by here — so match on what it says.
            let msg = format!("{e}");
            if msg.contains("could not run docker") {
                anyhow::bail!("{ERR_NO_DOCKER}");
            }
            return Err(e);
        }
    };
    if out.status.success() {
        return Ok(out);
    }
    if matches!(env_policy, BuildEnv::Scoped(_)) {
        anyhow::bail!("Scoped image command failed");
    }
    let combined = [
        String::from_utf8_lossy(&out.stdout).trim().to_string(),
        String::from_utf8_lossy(&out.stderr).trim().to_string(),
    ]
    .into_iter()
    .filter(|p| !p.is_empty())
    .collect::<Vec<_>>()
    .join("\n");
    anyhow::bail!("{}", map_docker_failure(args, &combined));
}

/// Turn docker's own output into the one sentence the user can act on.
fn map_docker_failure(args: &[&str], combined: &str) -> String {
    let lower = combined.to_ascii_lowercase();
    if lower.contains("cannot connect to the docker daemon")
        || lower.contains("is the docker daemon running")
    {
        return ERR_DOCKER_NOT_RUNNING.to_string();
    }
    if lower.contains("'buildx' is not a docker command")
        || lower.contains("unknown command \"buildx\"")
    {
        return ERR_NO_BUILDX.to_string();
    }
    if lower.contains("denied: requested access")
        || lower.contains("unauthorized")
        || lower.contains("authentication required")
    {
        return ERR_IMAGE_PUSH_DENIED.to_string();
    }
    format!(
        "docker {:?} failed: {}",
        args,
        tail(combined, MAX_FAILURE_OUTPUT)
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn legacy_encoded_archive_names_are_inspected() {
        let temp = tempfile::tempdir().unwrap();
        let archive = temp.path().join("legacy.zip");
        std::fs::write(
            &archive,
            serde_json::from_str::<Vec<u8>>(include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../tests/fixtures/archive-cp437.json"
            )))
            .unwrap(),
        )
        .unwrap();
        let mut unknown = Vec::new();
        inspect_archive(&archive, "output.zip", &mut unknown).unwrap();
        assert!(unknown.is_empty());
    }

    use super::*;
    use std::io::Read;

    #[test]
    fn mac_and_windows_native_outputs_cannot_be_published_to_linux() {
        for (os, bytes) in [
            ("macos", &[0xcf, 0xfa, 0xed, 0xfe][..]),
            ("windows", &[b'M', b'Z'][..]),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            std::fs::write(tmp.path().join("server"), bytes).unwrap();
            let mut declaration = read_test_declaration(tmp.path());
            declaration.start.command = Some(vec!["./server".into()]);
            let error = verify_artifact(tmp.path(), &declaration, os, "x86_64")
                .unwrap_err()
                .to_string();
            assert!(error.contains("Linux/x86_64"), "{error}");
        }
    }

    #[test]
    fn missing_declared_entry_fails_artifact_verification() {
        let tmp = tempfile::tempdir().unwrap();
        let declaration = read_test_declaration(tmp.path());
        let error = verify_artifact(tmp.path(), &declaration, "macos", "aarch64")
            .unwrap_err()
            .to_string();
        assert!(error.contains("server/index.mjs"), "{error}");
    }

    #[test]
    fn wrong_architecture_native_library_fails_artifact_verification() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("server")).unwrap();
        std::fs::write(tmp.path().join("server/index.mjs"), "ok").unwrap();
        let mut elf = vec![0x7f, b'E', b'L', b'F', 2, 1, 1, 0];
        elf.resize(20, 0);
        elf[18] = 183; // EM_AARCH64
        std::fs::write(tmp.path().join("native.so"), elf).unwrap();
        let error = verify_artifact(
            tmp.path(),
            &read_test_declaration(tmp.path()),
            "windows",
            "x86_64",
        )
        .unwrap_err()
        .to_string();
        assert!(
            error.contains("native.so") && error.contains("Linux/x86_64"),
            "{error}"
        );
    }

    #[test]
    fn jar_cannot_hide_wrong_architecture_native_library() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("server")).unwrap();
        std::fs::write(tmp.path().join("server/index.mjs"), "ok").unwrap();
        let jar = std::fs::File::create(tmp.path().join("app.jar")).unwrap();
        let mut zip = zip::ZipWriter::new(jar);
        zip.start_file("lib/native.so", zip::write::SimpleFileOptions::default())
            .unwrap();
        let mut elf = vec![0x7f, b'E', b'L', b'F', 2, 1, 1, 0];
        elf.resize(20, 0);
        elf[18] = 183;
        zip.write_all(&elf).unwrap();
        zip.finish().unwrap();

        let error = verify_artifact(
            tmp.path(),
            &read_test_declaration(tmp.path()),
            "macos",
            "aarch64",
        )
        .unwrap_err()
        .to_string();
        assert!(
            error.contains("app.jar")
                && error.contains("native.so")
                && error.contains("Linux/x86_64"),
            "{error}"
        );
    }

    #[test]
    fn uninspectable_nested_archive_is_unknown() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("server")).unwrap();
        std::fs::write(tmp.path().join("server/index.mjs"), "ok").unwrap();
        let jar = std::fs::File::create(tmp.path().join("app.jar")).unwrap();
        let mut zip = zip::ZipWriter::new(jar);
        zip.start_file("nested.jar", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"nested archive bytes").unwrap();
        zip.finish().unwrap();

        let result = verify_artifact(
            tmp.path(),
            &read_test_declaration(tmp.path()),
            "macos",
            "aarch64",
        )
        .unwrap();
        assert_eq!(result.status, "unknown");
        assert_eq!(result.unknown_files, vec!["app.jar!nested.jar"]);
    }

    #[test]
    fn nested_zip_magic_is_unknown_even_without_archive_extension() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("server")).unwrap();
        std::fs::write(tmp.path().join("server/index.mjs"), "ok").unwrap();
        let jar = std::fs::File::create(tmp.path().join("app.jar")).unwrap();
        let mut zip = zip::ZipWriter::new(jar);
        zip.start_file("payload.blob", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"PK\x03\x04nested bytes").unwrap();
        zip.finish().unwrap();
        let result = verify_artifact(
            tmp.path(),
            &read_test_declaration(tmp.path()),
            "macos",
            "aarch64",
        )
        .unwrap();
        assert_eq!(result.status, "unknown");
        assert_eq!(result.unknown_files, vec!["app.jar!payload.blob"]);
    }

    #[test]
    fn corrupt_jar_member_crc_is_unknown() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("server")).unwrap();
        std::fs::write(tmp.path().join("server/index.mjs"), "ok").unwrap();
        let path = tmp.path().join("app.jar");
        let jar = std::fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(jar);
        zip.start_file(
            "assets/data.txt",
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored),
        )
        .unwrap();
        let payload = b"first twenty bytes are fine; corrupt the remainder of this member";
        zip.write_all(payload).unwrap();
        zip.finish().unwrap();
        let mut bytes = std::fs::read(&path).unwrap();
        let start = bytes
            .windows(payload.len())
            .position(|window| window == payload)
            .unwrap();
        bytes[start + 30] ^= 0x01;
        std::fs::write(&path, bytes).unwrap();

        let result = verify_artifact(
            tmp.path(),
            &read_test_declaration(tmp.path()),
            "macos",
            "aarch64",
        )
        .unwrap();
        assert_eq!(result.status, "unknown");
        assert_eq!(result.unknown_files, vec!["app.jar!assets/data.txt"]);
    }

    #[test]
    fn nested_and_top_level_gzip_archives_are_unknown() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("server")).unwrap();
        std::fs::write(tmp.path().join("server/index.mjs"), "ok").unwrap();
        std::fs::write(tmp.path().join("outer.tgz"), b"\x1f\x8bnot inspected").unwrap();
        let jar = std::fs::File::create(tmp.path().join("app.jar")).unwrap();
        let mut zip = zip::ZipWriter::new(jar);
        zip.start_file("nested.tar.gz", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"\x1f\x8bnot inspected").unwrap();
        zip.finish().unwrap();

        let result = verify_artifact(
            tmp.path(),
            &read_test_declaration(tmp.path()),
            "macos",
            "aarch64",
        )
        .unwrap();
        assert_eq!(result.status, "unknown");
        assert!(result.unknown_files.contains(&"outer.tgz".to_string()));
        assert!(result
            .unknown_files
            .contains(&"app.jar!nested.tar.gz".to_string()));
    }

    #[test]
    fn opaque_tar_magic_is_unknown_inside_and_outside_zip() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("server")).unwrap();
        std::fs::write(tmp.path().join("server/index.mjs"), "ok").unwrap();
        let mut tar = vec![0; 512];
        tar[257..262].copy_from_slice(b"ustar");
        std::fs::write(tmp.path().join("outer.blob"), &tar).unwrap();
        let jar = std::fs::File::create(tmp.path().join("app.jar")).unwrap();
        let mut zip = zip::ZipWriter::new(jar);
        zip.start_file("nested.blob", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&tar).unwrap();
        zip.finish().unwrap();
        let result = verify_artifact(
            tmp.path(),
            &read_test_declaration(tmp.path()),
            "macos",
            "aarch64",
        )
        .unwrap();
        assert_eq!(result.status, "unknown");
        assert!(result.unknown_files.contains(&"outer.blob".to_string()));
        assert!(result
            .unknown_files
            .contains(&"app.jar!nested.blob".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn missing_declared_output_stops_before_archive_is_returned() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join(MANIFEST_FILE), serde_json::json!({
            "build": {"kind":"node", "output":"missing-output", "command":"true"},
            "start": {"fcRuntime":"custom.debian12", "command":["node"], "args":["server/index.mjs"], "layers":[], "port":9000}
        }).to_string()).unwrap();
        let error = match build_artifact(tmp.path(), None, None) {
            Ok(_) => panic!("declared output must exist before archive is returned"),
            Err(error) => error.to_string(),
        };
        assert!(
            error.contains(ERR_OUTPUT_MISSING) && error.contains("missing-output"),
            "{error}"
        );
    }

    #[test]
    fn versioned_native_library_is_inspected() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("server")).unwrap();
        std::fs::write(tmp.path().join("server/index.mjs"), "ok").unwrap();
        let mut elf = vec![0x7f, b'E', b'L', b'F', 2, 1, 1, 0];
        elf.resize(20, 0);
        elf[18] = 183;
        std::fs::write(tmp.path().join("libfoo.so.1"), elf).unwrap();
        let error = verify_artifact(
            tmp.path(),
            &read_test_declaration(tmp.path()),
            "macos",
            "aarch64",
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("libfoo.so.1"), "{error}");
    }

    #[test]
    fn cross_built_linux_x86_64_library_is_checked_on_mac_and_windows() {
        for os in ["macos", "windows"] {
            let tmp = tempfile::tempdir().unwrap();
            std::fs::create_dir(tmp.path().join("server")).unwrap();
            std::fs::write(tmp.path().join("server/index.mjs"), "ok").unwrap();
            let mut elf = vec![0x7f, b'E', b'L', b'F', 2, 1, 1, 0];
            elf.resize(20, 0);
            elf[18] = 62;
            std::fs::write(tmp.path().join("native.so"), elf).unwrap();
            let result = verify_artifact(
                tmp.path(),
                &read_test_declaration(tmp.path()),
                os,
                "aarch64",
            )
            .unwrap();
            assert_eq!(result.status, "checked", "{os}");
        }
    }

    #[test]
    fn unclassifiable_native_library_is_unknown() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("server")).unwrap();
        std::fs::write(tmp.path().join("server/index.mjs"), "ok").unwrap();
        std::fs::write(tmp.path().join("native.so"), b"unrecognized").unwrap();
        let result = verify_artifact(
            tmp.path(),
            &read_test_declaration(tmp.path()),
            "macos",
            "aarch64",
        )
        .unwrap();
        assert_eq!(result.status, "unknown");
        assert_eq!(result.unknown_files, vec!["native.so"]);
    }

    #[test]
    fn opaque_startup_entry_is_unknown() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("index.php"), "<?php echo 'ok';").unwrap();
        write_code_declaration(tmp.path(), "php", ".");
        let result = verify_artifact(
            tmp.path(),
            &read_app_declaration(tmp.path()).unwrap(),
            "macos",
            "aarch64",
        )
        .unwrap();
        assert_eq!(result.status, "unknown");
        assert!(result.unknown_files.contains(&"startup entry".to_string()));
    }

    #[test]
    fn container_image_platform_mismatch_stops_before_push() {
        let error = image_platform_result(Some("linux/arm64"))
            .unwrap_err()
            .to_string();
        assert!(error.contains("Linux/x86_64"), "{error}");
        assert_eq!(image_platform_result(None).unwrap().status, "unknown");
        assert_eq!(
            image_platform_result(Some("linux/amd64")).unwrap().status,
            "checked"
        );
    }

    #[cfg(unix)]
    #[test]
    fn container_build_does_not_push_when_image_metadata_has_wrong_platform() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            serde_json::json!({
                "build": {"kind":"container", "command":"true"},
                "start": {"port":9000}
            })
            .to_string(),
        )
        .unwrap();
        let target = ImagePushTarget {
            image: "example.test/app:sha",
            registry: "example.test",
            username: "u",
            password: "p",
        };
        let pushes = std::cell::Cell::new(0);
        let error = match build_artifact_with_push(
            BuildEnv::Legacy,
            tmp.path(),
            None,
            Some(&target),
            &|_, _| {
                pushes.set(pushes.get() + 1);
                Ok("example.test/app@sha256:".to_string() + &"a".repeat(64))
            },
            &|_| Ok(()),
            &|_, _| image_platform_result(Some("linux/arm64")),
        ) {
            Ok(_) => panic!("wrong-platform image must not be pushed"),
            Err(error) => error.to_string(),
        };
        assert!(error.contains("Linux/x86_64"), "{error}");
        assert_eq!(pushes.get(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn build_rejects_wrong_platform_before_creating_upload_artifact() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join(MANIFEST_FILE), serde_json::json!({
            "build": {"kind":"node", "output":".output", "command":"mkdir -p .output && printf 'MZ' > .output/server"},
            "start": {"fcRuntime":"custom.debian12", "command":["./server"], "args":[], "layers":[], "port":9000}
        }).to_string()).unwrap();
        let error = match build_artifact(tmp.path(), None, None) {
            Ok(_) => panic!("wrong-platform artifact must not be returned for upload"),
            Err(error) => error.to_string(),
        };
        assert!(error.contains("Linux/x86_64"), "{error}");
    }

    fn read_test_declaration(dir: &Path) -> AppDeclaration {
        write_code_declaration(dir, "node", ".");
        let mut declaration = read_app_declaration(dir).unwrap();
        declaration.start.command = Some(vec!["node".into()]);
        declaration.start.args = Some(vec!["server/index.mjs".into()]);
        declaration
    }

    #[test]
    fn oss_object_key_is_apps_appid_codezip() {
        assert_eq!(oss_object_key("app-123"), "apps/app-123/code.zip");
    }

    #[test]
    fn zip_dir_archives_files_with_relative_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("out");
        std::fs::create_dir_all(root.join("server")).unwrap();
        std::fs::write(root.join("server/index.mjs"), b"console.log(1)").unwrap();
        std::fs::write(root.join("public.txt"), b"hi").unwrap();

        let bytes = zip_dir(&root).unwrap();
        assert!(!bytes.is_empty());

        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().unwrap().into_owned())
            .collect();
        names.sort();
        assert!(
            names.iter().any(|n| n == "server/index.mjs"),
            "names: {names:?}"
        );
        assert!(names.iter().any(|n| n == "public.txt"), "names: {names:?}");

        let mut f = archive.by_name("server/index.mjs").unwrap();
        let mut s = String::new();
        f.read_to_string(&mut s).unwrap();
        assert_eq!(s, "console.log(1)");
    }

    #[test]
    fn zip_dir_excludes_git_and_daemon_runtime_files_from_checkout_root() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("app.py"), b"print('ok')").unwrap();
        std::fs::create_dir_all(tmp.path().join(".git/objects")).unwrap();
        std::fs::write(tmp.path().join(".git/HEAD"), b"ref: refs/heads/main").unwrap();
        let runtime_dir = teamclu_runtime_env::workspace_meta_dir_name(
            &teamclu_runtime_env::brand_short_name_from_env(),
        );
        std::fs::create_dir_all(tmp.path().join(&runtime_dir)).unwrap();
        std::fs::write(tmp.path().join(&runtime_dir).join("state.json"), b"{}").unwrap();

        let bytes = zip_dir(tmp.path()).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().unwrap().into_owned())
            .collect();
        assert!(names.iter().any(|name| name == "app.py"), "{names:?}");
        assert!(
            !names.iter().any(|name| name.starts_with(".git/")),
            "{names:?}"
        );
        assert!(
            !names.iter().any(|name| name.starts_with(&runtime_dir)),
            "{names:?}"
        );
    }

    #[test]
    fn output_dir_has_files_detects_empty_tree() {
        let tmp = tempfile::tempdir().unwrap();
        let empty = tmp.path().join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert!(!output_dir_has_files(&empty));

        std::fs::write(empty.join("x.txt"), b"x").unwrap();
        assert!(output_dir_has_files(&empty));
    }

    #[test]
    fn map_pnpm_failure_detects_frozen_lockfile() {
        // On stdout, which is where pnpm actually puts it.
        let msg = map_pnpm_failure(
            "pnpm",
            &["install", "--frozen-lockfile"],
            "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile",
            "",
        );
        assert_eq!(msg, ERR_LOCKFILE_MISMATCH);
    }

    /// A checkout that looks like a node app, for the cases about everything
    /// *except* which kind of app it is.
    fn node_checkout() -> tempfile::TempDir {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("package.json"), "{}").unwrap();
        tmp
    }

    fn write_container_declaration(
        workdir: &Path,
        dockerfile: &str,
        health_check_path: Option<&str>,
    ) {
        std::fs::write(
            workdir.join(MANIFEST_FILE),
            serde_json::json!({
                "build": {
                    "kind": "container",
                    "output": ".output",
                    "dockerfile": dockerfile,
                    "context": "."
                },
                "start": {
                    "port": 5000,
                    "healthCheckPath": health_check_path
                }
            })
            .to_string(),
        )
        .unwrap();
    }

    #[test]
    fn always_on_is_read_from_start_and_forwarded_only_when_set() {
        let tmp = node_checkout();
        let base = serde_json::json!({
            "build": {"kind": "node", "output": ".output"},
            "start": {"fcRuntime": "custom.debian12", "command": ["run"], "args": [], "layers": [], "port": 9000}
        });
        std::fs::write(tmp.path().join(MANIFEST_FILE), base.to_string()).unwrap();
        let off = read_app_declaration(tmp.path()).unwrap();
        assert_eq!(off.start.always_on, None);
        assert!(serde_json::to_value(&off).unwrap()["start"]
            .get("alwaysOn")
            .is_none());

        let mut on = base.clone();
        on["start"]["alwaysOn"] = serde_json::json!(true);
        std::fs::write(tmp.path().join(MANIFEST_FILE), on.to_string()).unwrap();
        let on = read_app_declaration(tmp.path()).unwrap();
        assert_eq!(on.start.always_on, Some(true));
        assert_eq!(
            serde_json::to_value(&on).unwrap()["start"]["alwaysOn"],
            true
        );

        let mut bad = base;
        bad["start"]["alwaysOn"] = serde_json::json!("yes");
        std::fs::write(tmp.path().join(MANIFEST_FILE), bad.to_string()).unwrap();
        assert!(read_app_declaration(tmp.path()).is_err());
    }

    fn write_code_declaration(workdir: &Path, kind: &str, output: &str) {
        std::fs::write(
            workdir.join(MANIFEST_FILE),
            serde_json::json!({
                "build": {"kind": kind, "output": output},
                "start": {
                    "fcRuntime": "custom.debian12",
                    "command": ["run"],
                    "args": [],
                    "layers": [],
                    "port": 9000
                }
            })
            .to_string(),
        )
        .unwrap();
    }

    #[test]
    fn an_app_with_no_manifest_is_refused() {
        let tmp = node_checkout();
        let err = read_app_declaration(tmp.path()).unwrap_err().to_string();
        assert_eq!(err, ERR_MISSING_MANIFEST);
        assert!(
            err.contains(r#""build""#) && err.contains(r#""start""#),
            "{err}"
        );
        // The reader is an agent in an app checkout: a repo-internal spec path
        // is nothing it can open.
        assert!(!err.contains("docs/specs"), "{err}");
    }

    #[test]
    fn an_app_with_no_package_json_is_not_inferred_as_container() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("Dockerfile"), "FROM scratch\n").unwrap();
        assert!(read_app_declaration(tmp.path()).is_err());
    }

    #[test]
    fn a_broken_manifest_is_refused() {
        let tmp = node_checkout();
        std::fs::write(tmp.path().join(MANIFEST_FILE), "{not json").unwrap();
        assert!(read_app_declaration(tmp.path()).is_err());
    }

    #[test]
    fn a_legacy_manifest_is_refused_with_migration_guidance() {
        let tmp = node_checkout();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            r#"{"runtime":"node","entry":"server/index.mjs"}"#,
        )
        .unwrap();
        let err = read_app_declaration(tmp.path()).unwrap_err().to_string();
        assert!(
            err.contains("legacy") && err.contains("build+start"),
            "{err}"
        );
    }

    #[test]
    fn legacy_fields_are_refused_even_alongside_build_and_start() {
        let tmp = node_checkout();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            r#"{
                "runtime":"node",
                "build":{"kind":"node","output":".output","command":null,"dockerfile":"Dockerfile","context":"."},
                "start":{"fcRuntime":"custom.debian10","command":["node"],"args":["server/index.mjs"],"port":9000}
            }"#,
        )
        .unwrap();
        assert_eq!(
            read_app_declaration(tmp.path()).unwrap_err().to_string(),
            ERR_LEGACY_MANIFEST
        );
    }

    #[test]
    fn a_valid_node_declaration_is_read_with_camel_case_fields() {
        let tmp = node_checkout();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            r#"{
                "build":{"kind":"node","output":"dist","command":null},
                "start":{
                    "fcRuntime":"custom.debian12",
                    "command":["node"],
                    "args":["index.js"],
                    "port":9000,
                    "layers":[],
                    "healthCheckPath":"/health"
                }
            }"#,
        )
        .unwrap();

        let declaration = read_app_declaration(tmp.path()).unwrap();
        assert_eq!(declaration.build.kind, "node");
        assert_eq!(declaration.build.output, "dist");
        assert_eq!(declaration.build.dockerfile, "Dockerfile");
        assert_eq!(declaration.build.context, ".");
        assert_eq!(
            declaration.start.fc_runtime.as_deref(),
            Some("custom.debian12")
        );
        assert_eq!(declaration.start.command, Some(vec!["node".to_string()]));
        assert_eq!(
            declaration.start.health_check_path.as_deref(),
            Some("/health")
        );
        let wire = serde_json::to_value(&declaration).unwrap();
        assert_eq!(wire["start"]["fcRuntime"], "custom.debian12");
        assert_eq!(wire["start"]["healthCheckPath"], "/health");
        assert!(wire["start"].get("fc_runtime").is_none());
    }

    #[test]
    fn omitted_build_output_defaults_by_kind() {
        for (kind, expected) in [
            ("node", ".output"),
            ("python", "."),
            ("go", "."),
            ("php", "."),
            ("java", "."),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            std::fs::write(
                tmp.path().join(MANIFEST_FILE),
                serde_json::json!({
                    "build": {"kind": kind},
                    "start": {
                        "fcRuntime": "custom.debian10",
                        "command": ["run"],
                        "args": [],
                        "layers": [],
                        "port": 9000
                    }
                })
                .to_string(),
            )
            .unwrap();
            assert_eq!(
                read_app_declaration(tmp.path()).unwrap().build.output,
                expected,
                "{kind}"
            );
        }
    }

    #[test]
    fn fc_runtime_is_validated_before_building() {
        let tmp = tempfile::tempdir().unwrap();
        write_code_declaration(tmp.path(), "python", ".");
        let mut raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(tmp.path().join(MANIFEST_FILE)).unwrap())
                .unwrap();
        raw["start"]["fcRuntime"] = serde_json::json!("python3.10");
        std::fs::write(tmp.path().join(MANIFEST_FILE), raw.to_string()).unwrap();
        let err = read_app_declaration(tmp.path()).unwrap_err().to_string();
        assert!(err.contains("invalid start.fcRuntime"), "{err}");

        let container = tempfile::tempdir().unwrap();
        write_container_declaration(container.path(), "Dockerfile", None);
        let mut raw: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(container.path().join(MANIFEST_FILE)).unwrap(),
        )
        .unwrap();
        raw["start"]["fcRuntime"] = serde_json::json!("custom.debian12");
        std::fs::write(container.path().join(MANIFEST_FILE), raw.to_string()).unwrap();
        let err = read_app_declaration(container.path())
            .unwrap_err()
            .to_string();
        assert!(err.contains("custom-container"), "{err}");
    }

    #[test]
    fn an_unknown_build_kind_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            r#"{
                "build":{"kind":"ruby","output":".","command":null,"dockerfile":"Dockerfile","context":"."},
                "start":{"fcRuntime":"custom.debian12","command":["ruby"],"args":["app.rb"],"port":9000}
            }"#,
        )
        .unwrap();
        let err = read_app_declaration(tmp.path()).unwrap_err().to_string();
        assert!(err.contains("ruby"), "{err}");
    }

    #[test]
    fn default_build_table_covers_all_six_kinds() {
        for kind in VALID_BUILD_KINDS {
            let plan = default_build_plan(kind).unwrap_or_else(|| panic!("missing {kind} plan"));
            assert!(!plan.is_empty(), "{kind} plan must have a default step");
        }
        assert_eq!(
            default_build_plan("node").unwrap(),
            ["pnpm install --frozen-lockfile", "pnpm build"]
        );
        assert!(default_build_plan("ruby").is_none());
    }

    #[test]
    fn project_preconditions_follow_declared_kind_not_file_inference() {
        for (kind, marker) in [
            ("node", ERR_NO_PACKAGE_JSON),
            ("python", ERR_NO_PYTHON_PROJECT),
            ("go", ERR_NO_GO_MOD),
            ("java", ERR_NO_JAVA_BUILD),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            write_code_declaration(tmp.path(), kind, ".output");
            // A Dockerfile must not make any of these kinds pass.
            std::fs::write(tmp.path().join("Dockerfile"), "FROM scratch\n").unwrap();
            let err = match build_artifact(tmp.path(), None, None) {
                Err(e) => e.to_string(),
                Ok(_) => panic!("{kind} app without its project marker must not build"),
            };
            assert_eq!(err, marker, "{kind}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn build_command_replaces_node_defaults_and_their_preconditions() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            serde_json::json!({
                "build": {
                    "kind": "node",
                    "output": "custom-out",
                    "command": "mkdir -p custom-out && printf overridden > custom-out/result.txt"
                },
                "start": {
                    "fcRuntime": "custom.debian12",
                    "command": ["node"],
                    "args": [],
                    "layers": [],
                    "port": 9000
                }
            })
            .to_string(),
        )
        .unwrap();

        let built = build_artifact(tmp.path(), None, None).unwrap();
        let bytes = built.product.archive().unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut result = String::new();
        archive
            .by_name("result.txt")
            .unwrap()
            .read_to_string(&mut result)
            .unwrap();
        assert_eq!(result, "overridden");
    }

    #[cfg(unix)]
    #[test]
    fn imported_build_allows_unignored_generated_output_but_rejects_source_mutation() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path();
        app_git::init_if_needed(work).unwrap();
        std::fs::write(work.join("source.txt"), "original").unwrap();
        let declaration = |command: &str| {
            serde_json::json!({
                "build": {"kind": "node", "output": "foo/./dist", "command": command},
                "start": {"fcRuntime": "custom.debian12", "command": ["node"],
                    "args": ["result.txt"], "layers": [], "port": 9000}
            })
        };
        std::fs::write(
            work.join(MANIFEST_FILE),
            declaration("mkdir -p foo/dist && printf built > foo/dist/result.txt").to_string(),
        )
        .unwrap();
        let revision = app_git::checkout_content_digest(work).unwrap();
        build_artifact_for_deploy(work, None, None, Some(&revision)).unwrap();
        assert_eq!(app_git::checkout_content_digest(work).unwrap(), revision);

        std::fs::write(
            work.join(MANIFEST_FILE),
            declaration(
                "mkdir -p foo/dist && printf built > foo/dist/result.txt && printf changed > source.txt",
            )
            .to_string(),
        )
        .unwrap();
        let revision = app_git::checkout_content_digest(work).unwrap();
        let error = match build_artifact_for_deploy(work, None, None, Some(&revision)) {
            Ok(_) => panic!("source mutation must reject the imported build"),
            Err(error) => error.to_string(),
        };
        assert!(
            error.contains("imported checkout changed during build"),
            "{error}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn container_override_replaces_dockerfile_precondition_through_build_artifact() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            serde_json::json!({
                "build": {
                    "kind": "container",
                    "command": "printf reached > override-ran && exit 23"
                },
                "start": {"port": 9000}
            })
            .to_string(),
        )
        .unwrap();
        let target = ImagePushTarget {
            image: "registry.example.com/apps/a:sha",
            registry: "registry.example.com",
            username: "u",
            password: "p",
        };

        let err = match build_artifact(tmp.path(), None, Some(&target)) {
            Err(err) => err.to_string(),
            Ok(_) => panic!("the intentionally failing override must stop the build"),
        };
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("override-ran")).unwrap(),
            "reached"
        );
        assert!(!err.contains(ERR_NO_DOCKERFILE), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn dirty_source_from_container_build_never_reaches_registry_push() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("tracked.txt"), b"original").unwrap();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            serde_json::json!({
                "build": { "kind": "container", "command": "printf changed > tracked.txt" },
                "start": { "port": 9000 }
            })
            .to_string(),
        )
        .unwrap();
        let target = ImagePushTarget {
            image: "registry.example.com/app:sha",
            registry: "registry.example.com",
            username: "u",
            password: "p",
        };
        let pushes = std::cell::Cell::new(0);
        let err = match build_artifact_with_push(
            BuildEnv::Legacy,
            tmp.path(),
            None,
            Some(&target),
            &|_, _| {
                pushes.set(pushes.get() + 1);
                Ok("example.test/app@sha256:".to_string() + &"a".repeat(64))
            },
            &|path| {
                if std::fs::read(path.join("tracked.txt"))? != b"original" {
                    anyhow::bail!("source changed during build");
                }
                Ok(())
            },
            &|_, _| image_platform_result(Some(FC_PLATFORM)),
        ) {
            Err(err) => err.to_string(),
            Ok(_) => panic!("dirty source must stop before registry push"),
        };
        assert!(err.contains("source changed during build"), "{err}");
        assert_eq!(pushes.get(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn container_override_receives_the_minted_image_reference() {
        let tmp = tempfile::tempdir().unwrap();
        run_shell_override(
            BuildEnv::Legacy,
            "printf %s \"$TEAMCLU_IMAGE\" > image.txt",
            tmp.path(),
            Some("registry.example.com/apps/a:sha"),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("image.txt")).unwrap(),
            "registry.example.com/apps/a:sha"
        );
    }

    #[test]
    fn pushed_image_reference_uses_the_registry_manifest_digest() {
        let digest = "a".repeat(64);
        let output = format!("latest: digest: sha256:{digest} size: 1234\n");
        assert_eq!(
            image_reference_from_push("registry.example/apps/a:latest", &output).unwrap(),
            format!("registry.example/apps/a@sha256:{digest}")
        );
        assert!(
            image_reference_from_push("registry.example/apps/a:latest", "push complete").is_err()
        );
    }

    #[test]
    fn container_build_returns_the_digest_reference_for_finalize() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            serde_json::json!({
                "build": {"kind": "container", "command": "true"},
                "start": {"port": 9000}
            })
            .to_string(),
        )
        .unwrap();
        let target = ImagePushTarget {
            image: "registry.example/apps/a:latest",
            registry: "registry.example",
            username: "u",
            password: "p",
        };
        let digest_reference = format!("registry.example/apps/a@sha256:{}", "a".repeat(64));
        let built = build_artifact_with_push(
            BuildEnv::Legacy,
            tmp.path(),
            None,
            Some(&target),
            &|_, _| Ok(digest_reference.clone()),
            &|_| Ok(()),
            &|_, _| image_platform_result(Some(FC_PLATFORM)),
        )
        .unwrap();
        assert_eq!(built.product.image(), Some(digest_reference.as_str()));
    }

    #[test]
    fn php_without_composer_archives_declared_output() {
        let tmp = tempfile::tempdir().unwrap();
        write_code_declaration(tmp.path(), "php", "public");
        std::fs::create_dir(tmp.path().join("public")).unwrap();
        std::fs::write(tmp.path().join("public/index.php"), "<?php echo 'ok';").unwrap();

        let built = build_artifact(tmp.path(), None, None).unwrap();
        assert!(built.product.archive().is_some());
    }

    #[test]
    fn a_container_app_declares_its_dockerfile_and_port() {
        let tmp = tempfile::tempdir().unwrap();
        write_container_declaration(tmp.path(), "deploy/Dockerfile", Some("/api/health"));

        let declaration = read_app_declaration(tmp.path()).unwrap();
        assert_eq!(declaration.build.kind, "container");
        assert_eq!(declaration.start.port, 5000);
        assert_eq!(declaration.build.dockerfile, "deploy/Dockerfile");
        assert_eq!(declaration.build.context, ".");
        assert_eq!(
            declaration.start.health_check_path.as_deref(),
            Some("/api/health")
        );
    }

    #[test]
    fn a_declaration_path_that_climbs_out_of_the_checkout_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            r#"{
                "build":{"kind":"container","output":".output","dockerfile":"../../etc/Dockerfile","context":"/etc"},
                "start":{"port":9000}
            }"#,
        )
        .unwrap();

        assert!(read_app_declaration(tmp.path()).is_err());
    }

    #[test]
    fn a_health_check_path_must_be_a_path() {
        let tmp = tempfile::tempdir().unwrap();
        write_container_declaration(tmp.path(), "Dockerfile", Some("api/health"));
        assert!(read_app_declaration(tmp.path()).is_err());
    }

    #[test]
    fn a_container_build_without_a_registry_says_so() {
        // Not a build failure in the app: the control plane decides which
        // handle a deploy carries, and this one carried none.
        let tmp = tempfile::tempdir().unwrap();
        write_container_declaration(tmp.path(), "Dockerfile", None);
        std::fs::write(tmp.path().join("Dockerfile"), "FROM scratch\n").unwrap();

        // Matched rather than `unwrap_err`, which would need `BuildOutput` to
        // be `Debug` — and the archive variant holds up to 50 MiB of bytes
        // that nothing should ever be able to print into a log.
        let err = match build_artifact(tmp.path(), None, None) {
            Err(e) => e.to_string(),
            Ok(_) => panic!("a container app with no registry must not build"),
        };
        assert_eq!(err, ERR_NO_PUSH_TARGET);
    }

    #[test]
    fn an_image_is_retagged_with_the_commit_that_was_built() {
        assert_eq!(
            image_tagged_with("registry.example.com/apps/tc-app-1:303adca", "a43b715").as_deref(),
            Some("registry.example.com/apps/tc-app-1:a43b715"),
        );
    }

    #[test]
    fn retagging_leaves_a_registry_port_alone() {
        // The last `:` is the port, not a tag — appending must not eat it.
        assert_eq!(
            image_tagged_with("localhost:5000/apps/tc-app-1", "a43b715").as_deref(),
            Some("localhost:5000/apps/tc-app-1:a43b715"),
        );
        assert_eq!(
            image_tagged_with("localhost:5000/apps/tc-app-1:old", "a43b715").as_deref(),
            Some("localhost:5000/apps/tc-app-1:a43b715"),
        );
    }

    #[test]
    fn a_digest_reference_and_an_unusable_tag_are_left_as_minted() {
        // Already immutable; there is no tag to correct.
        assert_eq!(
            image_tagged_with("registry.example.com/apps/a@sha256:abc", "a43b715"),
            None,
        );
        // A tag the registry would reject is not an improvement on a stale one.
        for bad in ["", "-leading", "has space", "has/slash"] {
            assert_eq!(
                image_tagged_with("registry.example.com/apps/a:old", bad),
                None,
                "{bad:?}",
            );
        }
    }

    #[test]
    fn a_container_app_without_a_dockerfile_says_which_file_is_missing() {
        let tmp = tempfile::tempdir().unwrap();
        write_container_declaration(tmp.path(), "deploy/Dockerfile", None);
        let declaration = read_app_declaration(tmp.path()).unwrap();
        let target = ImagePushTarget {
            image: "registry.example.com/ns/app:sha",
            registry: "registry.example.com",
            username: "u",
            password: "p",
        };

        let err = build_image(BuildEnv::Legacy, tmp.path(), &declaration.build, &target)
            .unwrap_err()
            .to_string();
        assert!(err.starts_with(ERR_NO_DOCKERFILE), "{err}");
        assert!(err.contains("deploy/Dockerfile"), "{err}");
    }

    #[test]
    fn fc_container_build_disables_provenance_and_keeps_amd64_local_load() {
        let build = AppBuildSpec {
            kind: "container".into(),
            output: ".output".into(),
            command: None,
            dockerfile: "deploy/Dockerfile".into(),
            context: "app".into(),
        };
        let target = ImagePushTarget {
            image: "registry.example.com/ns/app:sha",
            registry: "registry.example.com",
            username: "u",
            password: "p",
        };
        assert_eq!(
            build_image_args(&build, &target),
            [
                "buildx",
                "build",
                "--platform",
                "linux/amd64",
                "--provenance=false",
                "--file",
                "deploy/Dockerfile",
                "--tag",
                "registry.example.com/ns/app:sha",
                "--load",
                "app",
            ]
        );
    }

    #[test]
    fn registry_credentials_are_staged_private_and_never_in_a_command_line() {
        use base64::Engine as _;
        let dir = tempfile::tempdir().unwrap();
        let target = ImagePushTarget {
            image: "registry.example.com/ns/app:sha",
            registry: "registry.example.com",
            username: "temp-user",
            password: "s3cret",
        };
        write_registry_config(dir.path(), &target).unwrap();

        let raw = std::fs::read_to_string(dir.path().join("config.json")).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let auth = parsed["auths"]["registry.example.com"]["auth"]
            .as_str()
            .unwrap();
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(auth)
                .unwrap(),
            b"temp-user:s3cret"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join("config.json"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "the password is in this file");
        }
    }

    #[test]
    fn docker_failures_name_the_thing_the_user_can_fix() {
        assert_eq!(
            map_docker_failure(
                &["push", "x"],
                "Cannot connect to the Docker daemon at unix:///var/run/docker.sock."
            ),
            ERR_DOCKER_NOT_RUNNING
        );
        assert_eq!(
            map_docker_failure(
                &["buildx", "build"],
                "docker: 'buildx' is not a docker command."
            ),
            ERR_NO_BUILDX
        );
        assert_eq!(
            map_docker_failure(
                &["push", "x"],
                "denied: requested access to the resource is denied"
            ),
            ERR_IMAGE_PUSH_DENIED
        );
        // Anything else keeps docker's own words: they are the only account of
        // what went wrong inside someone's Dockerfile.
        let other = map_docker_failure(&["buildx", "build"], "ERROR: failed to solve: pip died");
        assert!(other.contains("pip died"), "{other}");
    }

    #[test]
    fn map_pnpm_failure_names_an_app_with_no_code() {
        let msg = map_pnpm_failure(
            "pnpm",
            &["install", "--frozen-lockfile"],
            " ERR_PNPM_NO_PKG_MANIFEST  No package.json found in /apps/app-1",
            "",
        );
        assert_eq!(msg, ERR_NO_PACKAGE_JSON);
    }

    #[test]
    fn map_pnpm_failure_reports_what_pnpm_wrote_on_stdout() {
        // The shape of the failure this was written for: the reason is on
        // stdout and stderr holds an unrelated warning, so reading stderr alone
        // reported the warning as the cause. A code with no friendly mapping of
        // its own, so what is being checked is that the raw cause survives.
        let msg = map_pnpm_failure(
            "pnpm",
            &["install", "--frozen-lockfile"],
            " ERR_PNPM_FETCH_404  GET https://registry/x: Not Found",
            " WARN  Issue while reading \"/home/me/.npmrc\". Failed to replace env in config: ${NODE_AUTH_TOKEN}",
        );
        assert!(
            msg.contains("ERR_PNPM_FETCH_404"),
            "the actual cause must survive: {msg}"
        );
        assert_ne!(msg, ERR_LOCKFILE_MISMATCH);
    }

    #[test]
    fn a_healthy_lockfile_line_is_not_a_mismatch() {
        // `pnpm install` says this on the way to succeeding at resolution, so
        // matching the bare word "lockfile" against stdout would report every
        // later failure as a stale lockfile.
        let msg = map_pnpm_failure(
            "pnpm",
            &["install", "--frozen-lockfile"],
            "Lockfile is up to date, resolution step is skipped\nERR_PNPM_FETCH_404  GET https://registry/x: Not Found",
            "",
        );
        assert_ne!(msg, ERR_LOCKFILE_MISMATCH);
        assert!(msg.contains("ERR_PNPM_FETCH_404"), "{msg}");
    }

    #[test]
    fn a_long_log_is_carried_by_its_tail() {
        let noise = "a".repeat(MAX_FAILURE_OUTPUT * 2);
        let msg = map_pnpm_failure("pnpm", &["build"], &format!("{noise}\nthe real error"), "");
        assert!(msg.contains("the real error"), "tail must survive");
        assert!(
            msg.len() < MAX_FAILURE_OUTPUT + 200,
            "message must stay bounded: {}",
            msg.len()
        );
    }

    #[test]
    fn max_artifact_bytes_is_fifty_mebibytes() {
        assert_eq!(MAX_ARTIFACT_BYTES, 50 * 1024 * 1024);
    }

    #[cfg(unix)]
    #[test]
    fn a_noisy_command_does_not_deadlock_on_a_full_pipe() {
        // Draining the pipes only after the child exits deadlocks anything that
        // writes more than a pipe buffer (~64 KiB) — which `pnpm install` on the
        // tanstack template comfortably does. The child blocked on a full pipe,
        // never exited, and the build died at the 10-minute timeout instead.
        let tmp = tempfile::tempdir().unwrap();
        let script = "i=0; while [ $i -lt 3000 ]; do \
             echo 0123456789012345678901234567890123456789012345678901234567890123; \
             echo 0123456789012345678901234567890123456789012345678901234567890123 >&2; \
             i=$((i+1)); done";
        let out = run_with_timeout(
            BuildEnv::Legacy,
            "sh",
            &["-c", script],
            tmp.path(),
            Duration::from_secs(60),
            "timed out",
        )
        .expect("a chatty command must finish, not time out");
        assert!(
            out.stdout.len() > 128 * 1024,
            "stdout: {}",
            out.stdout.len()
        );
        assert!(
            out.stderr.len() > 128 * 1024,
            "stderr: {}",
            out.stderr.len()
        );
    }

    #[test]
    fn explicit_declaration_round_trips_without_null_optional_start_fields() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("teamclu.app.json"),
            r#"{
              "build": {"kind": "node"},
              "start": {"fcRuntime": "custom.debian10", "command": ["/var/fc/lang/nodejs20/bin/node"], "args": ["server/index.mjs"], "port": 9000, "layers": []}
            }"#,
        )
        .unwrap();

        let declaration = read_app_declaration(tmp.path()).unwrap();
        assert_eq!(declaration.build.kind, "node");
        assert_eq!(declaration.build.output, ".output");
        assert_eq!(
            declaration.start.fc_runtime.as_deref(),
            Some("custom.debian10")
        );
        assert_eq!(declaration.start.port, 9000);
        // This is the JSON forwarded from the build response to FC finalize.
        assert_eq!(
            serde_json::to_value(&declaration).unwrap(),
            serde_json::from_str::<serde_json::Value>(include_str!(
                "../../../../services/fc/test/fixtures/daemon-explicit-declaration.json"
            ))
            .unwrap()
        );
        let container = tempfile::tempdir().unwrap();
        write_container_declaration(container.path(), "Dockerfile", None);
        let container_wire =
            serde_json::to_value(read_app_declaration(container.path()).unwrap()).unwrap();
        assert_eq!(container_wire["start"]["port"], 5000);
        for absent in ["fcRuntime", "command", "args", "layers"] {
            assert!(
                container_wire["start"].get(absent).is_none(),
                "{absent} must be omitted"
            );
        }
    }

    #[test]
    fn start_entry_is_rejected_with_explicit_declaration_guidance() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("teamclu.app.json"),
            r#"{"build":{"kind":"node"},"start":{"entry":"server/index.mjs","fcRuntime":"custom.debian10","command":["/bin/bash"]}}"#,
        )
        .unwrap();
        let err = read_app_declaration(tmp.path()).unwrap_err().to_string();
        assert!(
            err.contains("start.entry") && err.contains("amuxd app runtime"),
            "{err}"
        );
    }

    #[test]
    fn code_app_requires_an_explicit_port() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(MANIFEST_FILE),
            r#"{"build":{"kind":"go"},"start":{"fcRuntime":"custom.debian10","command":["./main"],"args":[],"layers":[]}}"#,
        )
        .unwrap();
        let err = read_app_declaration(tmp.path()).unwrap_err().to_string();
        assert!(
            err.contains("start.port") && err.contains("required"),
            "{err}"
        );
    }
}

#[test]
fn b2_artifact_snapshot_uses_only_git_blobs() {
    let dir = tempfile::tempdir().unwrap();
    let git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(dir.path())
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-b", "test"]);
    std::fs::write(dir.path().join("input"), "confirmed").unwrap();
    git(&["add", "input"]);
    git(&[
        "-c",
        "user.name=A",
        "-c",
        "user.email=a@example.org",
        "commit",
        "-m",
        "input",
    ]);
    let tree = git(&["rev-parse", "HEAD^{tree}"]);
    std::fs::write(dir.path().join("input"), "changed").unwrap();
    std::fs::write(dir.path().join(".env"), "ignored").unwrap();
    let snapshot = app_git::build_snapshot(dir.path(), &tree).unwrap();
    assert_eq!(
        std::fs::read(snapshot.path().join("input")).unwrap(),
        b"confirmed"
    );
    assert!(!snapshot.path().join(".env").exists());
    assert!(!snapshot.path().join(".git").exists());
    snapshot.verify().unwrap();
    assert!(snapshot
        .path()
        .join("input")
        .metadata()
        .unwrap()
        .permissions()
        .readonly());
    std::fs::remove_file(snapshot.path().join("input")).unwrap();
    std::fs::write(snapshot.path().join("input"), "replaced").unwrap();
    assert!(snapshot.verify().is_err());
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourcePin {
    app_id: uuid::Uuid,
    app_environment_id: uuid::Uuid,
    repository_id: String,
    branch: String,
    binding_revision: String,
    commit_sha: String,
    tree_sha: String,
}

fn sha256(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

// AppDeclaration and migrations use ASCII field names, strings, booleans
// and integer ports. Sort explicitly even when serde_json preserves order.
fn canonical_digest(value: impl Serialize) -> anyhow::Result<String> {
    let mut value = serde_json::to_value(value)?;
    value.sort_all_objects();
    Ok(sha256(&serde_json::to_vec(&value)?))
}

fn build_toolchain(workdir: &Path, spec: &AppBuildSpec) -> anyhow::Result<Value> {
    let tools: &[&str] = if spec
        .command
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        if spec.kind == "container" {
            &["sh", "docker"]
        } else {
            &["sh"]
        }
    } else {
        match spec.kind.as_str() {
            "node" => &["node", "pnpm"],
            "go" => &["go"],
            "container" => &["docker"],
            "php" if workdir.join("composer.json").is_file() => &["composer", "php"],
            "python" if workdir.join("requirements.txt").is_file() => &["pip"],
            "java" if workdir.join("pom.xml").is_file() && !workdir.join("mvnw").is_file() => {
                &["java", "mvn"]
            }
            "java" if !workdir.join("pom.xml").is_file() && !workdir.join("gradlew").is_file() => {
                &["java", "gradle"]
            }
            "java" => &["java"],
            _ => &[],
        }
    };
    let mut programs = json!({});
    for tool in tools {
        let mut file = std::fs::File::open(build_tool_program(tool))
            .map_err(|_| anyhow::anyhow!("Cannot identify {tool} for build"))?;
        let mut hash = Sha256::new();
        std::io::copy(&mut file, &mut hash)?;
        programs[*tool] = json!(format!("sha256:{:x}", hash.finalize()));
    }
    Ok(programs)
}

/// Keep the caller's checkout out of the build. No key, login, config,
/// attempt-specific registry tag or staging URL is part of the input hash.
pub fn build_scoped(
    workdir: &Path,
    git: &BuildGitContext<'_>,
    push: Option<&ImagePushTarget<'_>>,
    expected: &AppDeclaration,
) -> anyhow::Result<(BuildOutput, Value)> {
    let pin = git
        .pin
        .ok_or_else(|| anyhow::anyhow!("Missing source pin"))?;
    let commit = prepare_git_build(workdir, git)?;
    let snapshot = app_git::build_snapshot(workdir, &pin.tree_sha)?;
    let dir = snapshot.path();
    let declaration = read_app_declaration(dir)?;
    anyhow::ensure!(
        &declaration == expected && (declaration.build.kind == "container") == push.is_some(),
        "Deployment declaration changed"
    );
    let migrations = super::app_migrations::read_app_migrations(dir)?;
    let declaration_digest = canonical_digest(&declaration)?;
    let migration_digest = canonical_digest(&migrations)?;
    let toolchain = build_toolchain(dir, &declaration.build)?;
    let inputs = canonical_digest(json!({
        "treeSha": pin.tree_sha, "declarationDigest":declaration_digest, "migrationDigest":migration_digest,
        "lockfiles":snapshot.lockfiles(),"toolchain":toolchain, "daemon":env!("CARGO_PKG_VERSION"),
        "platform":FC_PLATFORM,"os":std::env::consts::OS,"arch":std::env::consts::ARCH,
        "build":declaration.build, "defaultPlan":default_build_plan(&declaration.build.kind)
    }))?;
    let verify = |_: &Path| -> anyhow::Result<()> {
        snapshot.verify()?;
        if push.is_none() {
            let output = dir.join(&declaration.build.output);
            anyhow::ensure!(
                output.canonicalize()?.starts_with(dir.canonicalize()?),
                "Build output escaped snapshot"
            );
            for file in walkdir::WalkDir::new(output).follow_links(false) {
                anyhow::ensure!(
                    !file?.path_is_symlink(),
                    "Build output cannot contain symbolic links"
                );
            }
        }
        verify_git_build_revision(workdir, git)
    };
    // Omitting the legacy Git context here preserves the exact attempt tag.
    let home = tempfile::tempdir()?;
    let policy = BuildEnv::Scoped(home.path());
    let mut built = build_artifact_with_push(
        policy,
        dir,
        None,
        push,
        &|dir, target| push_image(policy, dir, target),
        &verify,
        &|dir, image| verify_image_platform(policy, dir, image),
    )?;
    verify(dir)?;
    anyhow::ensure!(
        built.declaration == declaration && built.migrations == migrations,
        "Build inputs changed"
    );
    let artifact_digest = match &built.product {
        BuildProduct::Archive(bytes) => sha256(bytes),
        BuildProduct::Image(image) => image
            .split_once('@')
            .ok_or_else(|| anyhow::anyhow!("Missing pushed manifest digest"))?
            .1
            .to_owned(),
    };
    built.git_commit_sha = commit;
    Ok((
        built,
        json!({"commitSha":pin.commit_sha,"treeSha":pin.tree_sha,
        "declarationDigest":declaration_digest,"migrationDigest":migration_digest,
        "artifactDigest":artifact_digest,"buildInputDigest":inputs}),
    ))
}

#[test]
#[cfg(unix)]
fn b2_artifact_real_scoped_zip_and_source_drift() {
    // Set a parent sentinel in a separate process, never in the concurrent test runner.
    if std::env::var_os("TEAMCLU_BUILD_FIXTURE_SECRET").is_none() {
        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "sync::app_build::b2_artifact_real_scoped_zip_and_source_drift",
            ])
            .env("TEAMCLU_BUILD_FIXTURE_SECRET", "test-sentinel-4301")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("checkout");
    std::fs::create_dir(&dir).unwrap();
    let remote = root.path().join("remote.git");
    let url = remote.to_str().unwrap();
    let git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(&dir)
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{:?}", out);
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    git(&["init", "--bare", "-b", "main", url]);
    git(&["init", "-b", "test"]);
    git(&["remote", "add", "origin", url]);
    git(&["config", "user.name", "A"]);
    git(&["config", "user.email", "a@example.org"]);
    std::fs::write(dir.join(".gitignore"), ".env\n").unwrap();
    std::fs::write(dir.join(".env"), "ignored").unwrap();
    std::fs::write(dir.join("input"), "console.log(1)").unwrap();
    std::fs::write(dir.join("pnpm-lock.yaml"), "fixture").unwrap();
    std::fs::create_dir(dir.join("migrations")).unwrap();
    std::fs::write(dir.join("migrations/1_test.sql"), "SELECT 1;\n").unwrap();
    std::fs::write(dir.join(MANIFEST_FILE),json!({
        "build":{"kind":"node","command":"mkdir out && cat input > out/server.js && printf %s \"$TEAMCLU_BUILD_FIXTURE_SECRET\" >> out/server.js","output":"out"},
        "start":{"command":["node"],"args":["server.js"],"fcRuntime":"custom.debian12","layers":[],"port":9000}
    }).to_string()).unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "fixture"]);
    git(&["push", "origin", "test"]);
    git(&["branch", "prod"]);
    git(&["push", "origin", "prod"]);
    let pin = SourcePin {
        app_id: uuid::Uuid::nil(),
        app_environment_id: uuid::Uuid::from_u128(1),
        branch: "test".into(),
        repository_id: "github:123".into(),
        binding_revision: "3".into(),
        commit_sha: git(&["rev-parse", "HEAD"]),
        tree_sha: git(&["rev-parse", "HEAD^{tree}"]),
    };
    let ctx = BuildGitContext {
        app_id: &pin.app_id.to_string(),
        commit_sha: &pin.commit_sha,
        remote_url: url,
        http_url: None,
        deploy_key_pem: "",
        pin: Some(&pin),
    };
    let home = tempfile::tempdir().unwrap();
    let failure = run_shell_override(
        BuildEnv::Scoped(home.path()),
        "printf test-sentinel-4301 >&2; exit 1",
        &dir,
        None,
    )
    .unwrap_err();
    assert!(!format!("{failure:?}").contains("test-sentinel-4301"));
    let declaration = read_app_declaration(&dir).unwrap();
    let (built, proof) = build_scoped(&dir, &ctx, None, &declaration).unwrap();
    let bytes = built.product.archive().unwrap();
    assert!(!proof.to_string().contains("test-sentinel-4301"));
    assert_eq!(proof["artifactDigest"], sha256(&bytes));
    assert_eq!(
        proof["declarationDigest"],
        "sha256:148098bb8e5e3f4ad3e741be7505f9d535c0085526f1976fd9095025171cb5e7"
    );
    assert_eq!(
        proof["migrationDigest"],
        "sha256:e945c0d2413701ae3329776b0415eb7d78408249fa12a18117501b6ffbd70758"
    );
    assert_eq!(
        canonical_digest(json!([])).unwrap(),
        "sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"
    );
    assert_eq!(proof["buildInputDigest"].as_str().unwrap().len(), 71);
    assert!(!dir.join("out").exists());
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
    assert_eq!(archive.len(), 1);
    let mut text = String::new();
    archive
        .by_name("server.js")
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(text, "console.log(1)");
    git(&["switch", "prod"]);
    assert!(verify_git_build_revision(&dir, &ctx).is_err());
    git(&["commit", "--allow-empty", "-m", "moved"]);
    git(&["push", "origin", "HEAD:refs/heads/test"]);
    git(&["switch", "test"]);
    assert!(verify_git_build_revision(&dir, &ctx)
        .unwrap_err()
        .to_string()
        .contains(app_git::ERR_DEPLOY_REMOTE_MOVED));
    let wrong = BuildGitContext {
        remote_url: "git@example.org:wrong.git",
        pin: None,
        ..ctx
    };
    assert!(prepare_git_build(&dir, &wrong).is_err());
    assert_eq!(git(&["remote", "get-url", "origin"]), url);
    assert!(git(&["config", "--local", "--list"])
        .find("core.sshcommand=")
        .is_none());
}
