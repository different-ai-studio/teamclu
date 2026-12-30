//! `deploy` — the same legs the desktop UI runs: preflight, mint the upload
//! handle, have the local daemon build and upload the artifact, publish it.

use crate::OpError;
use std::time::Duration;

use serde_json::{json, Value};

use crate::daemon::daemon_error_text;
use crate::redact::redact_deploy_secrets;
use crate::row::{app_brief, app_path, is_gitea_managed, row_id, row_str};
use crate::{AppOps, Method};

/// Recovery shared by the CLI's preflight checks and the daemon's build checks.
pub const DEPLOY_GIT_SYNC_HINT: &str = concat!(
    "In the app checkout, run `git status` and save any local changes in a commit or stash. ",
    "If your branch is only behind, run `git pull --ff-only`. ",
    "If it has diverged, reconcile the branches manually. ",
    "Restore any stashed work, commit and push the changes you want to deploy, then retry."
);

/// What the caller asked of one deploy.
#[derive(Debug, Clone, Copy, Default)]
pub struct DeployArgs {
    /// The revision carries a database migration the caller meant to ship.
    pub migration_intent: bool,
    /// Switch an app still on its old domain to its app-code domain once the
    /// deploy succeeds. A host's approval can also say yes.
    pub use_app_code_domain: bool,
}

/// A short-lived Gitea deploy key for the app's repo, as the daemon needs it.
pub struct GitCredential {
    pub remote_url: String,
    pub private_key_pem: String,
    pub deploy_key_id: Option<i64>,
    /// The repo's HTTPS address under per-account Gitea auth. Forwarded to the
    /// daemon, which points the checkout's people and agents at it while the
    /// deploy key keeps serving the daemon's own SSH fetch and push.
    pub git_http_url: Option<String>,
}

/// Mint a deploy key for the app's Gitea repo — for a deploy's fetch, a seed's
/// push, or a download's clone.
pub async fn mint_git_credential(ops: &AppOps<'_>, app_id: &str) -> Result<GitCredential, OpError> {
    let cred = ops
        .get(
            &app_path(app_id, "/git-credential"),
            "Minting a deploy key for the app's repository",
        )
        .await?;
    let remote_url = row_str(&cred, "remoteUrl").unwrap_or_default().to_string();
    let private_key_pem = cred
        .get("privateKeyPem")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if remote_url.is_empty() || private_key_pem.trim().is_empty() {
        return Err(OpError::upstream(
            "git_credential_unavailable",
            "Could not mint a Gitea deploy credential for this app.",
        ));
    }
    Ok(GitCredential {
        remote_url,
        private_key_pem,
        deploy_key_id: cred.get("deployKeyId").and_then(Value::as_i64),
        git_http_url: row_str(&cred, "gitHttpUrl").map(str::to_string),
    })
}

/// Give a minted key back once the daemon is done with it.
///
/// The server revokes expired keys only when something asks the same repo for
/// another one, so a repo that is seeded or deployed and then left alone keeps
/// every key it was ever issued. Never fails the work it follows.
pub async fn return_git_credential(ops: &AppOps<'_>, app_id: &str, deploy_key_id: Option<i64>) {
    if let Some(key_id) = deploy_key_id {
        let _ = ops
            .cloud
            .send(
                Method::Delete,
                &app_path(app_id, &format!("/git-credential/{key_id}")),
                None,
                None,
            )
            .await;
    }
}

pub fn require_artifact_verification(build: &Value, revision: &str) -> Result<(), OpError> {
    let verification = build.get("artifactVerification");
    if verification.and_then(|value| row_str(value, "status")) == Some("checked")
        && verification.and_then(|value| row_str(value, "revision")) == Some(revision)
        && verification
            .and_then(|value| value.get("unknownFiles"))
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
    {
        return Ok(());
    }
    let unknown = verification
        .and_then(|value| value.get("unknownFiles"))
        .and_then(Value::as_array)
        .map(|files| {
            files
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        })
        .filter(|files| !files.is_empty());
    Err(OpError::conflict("artifact_verification_unknown", format!(
        "artifact_verification_unknown: selected daemon could not verify the Linux/x86_64 artifact{}; run an explicit target-runtime test before publishing",
        unknown.map(|files| format!(" ({files})")).unwrap_or_default()
    )))
}

/// How a failed deploy is reported back.
///
/// Failed builds use the normal status transition. A deploy that never got
/// past approval only withdraws its preflight: a reused preflight may already
/// belong to another window's build.
pub fn deploy_failure_request(
    token: &str,
    build_started: bool,
    reason: &str,
) -> (Method, &'static str, Value) {
    if build_started {
        (
            Method::Patch,
            "",
            json!({ "fcStatus": "deploy_error", "deployToken": token, "deployError": redact_deploy_secrets(reason) }),
        )
    } else {
        (
            Method::Delete,
            "/deploy/preflight",
            json!({ "deployToken": token }),
        )
    }
}

/// Where this deploy's build output goes, as the control plane minted it.
enum DeployHandle {
    /// Presigned OSS PUT for a code archive.
    Upload(String),
    /// Registry handle for an image, passed to the daemon verbatim.
    Push(Value),
}

/// The daemon could not read the checkout's declaration. A missing file gets
/// the way to make one; anything else (bad JSON, a legacy shape) the daemon's
/// own words, which name the field at fault.
fn declaration_error(e: &crate::DaemonError) -> OpError {
    let text = daemon_error_text(e);
    if text.contains(&format!("{} is required", crate::DECLARATION_FILE)) {
        return OpError::conflict(
            "declaration_missing",
            format!(
                "The checkout has no {}. {}",
                crate::DECLARATION_FILE,
                crate::missing_declaration_hint()
            ),
        )
        .with_next(crate::next_cmd("runtime"));
    }
    OpError::conflict(
        "declaration_unreadable",
        format!("Could not read the app's build + start declaration: {text}"),
    )
    .with_next(crate::next_cmd("runtime"))
}

/// Preflight and start both check the selected commit against the forge.
fn explain_deploy_head_conflict(mut error: OpError) -> OpError {
    if error.code == "revision_mismatch" {
        error.message = format!(
            "The remote repository no longer matches the selected deploy commit. {DEPLOY_GIT_SYNC_HINT}"
        );
    }
    error
}

fn source_conflict() -> OpError {
    OpError::conflict(
        "app_source_conflict",
        "Deployment evidence differs from the confirmed environment and source",
    )
}

fn is_lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn confirmed_source(row: &Value) -> Result<Option<&Value>, OpError> {
    let pin = &row["sourcePin"];
    if row["appEnvironmentId"].is_null() && pin.is_null() && row["environmentMode"] != "multi" {
        return Ok(None);
    }
    let local = &row["workSource"];
    if pin["appId"] != row["id"]
        || pin["appEnvironmentId"] != row["appEnvironmentId"]
        || !pin["appEnvironmentId"]
            .as_str()
            .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok())
        || row_str(pin, "repositoryId").is_none()
        || ["commitSha", "treeSha"]
            .iter()
            .any(|&k| !pin[k].as_str().is_some_and(|s| is_lower_hex(s, 40)))
        || local["clean"] != true
        || (!local["repositoryId"].is_null() && local["repositoryId"] != pin["repositoryId"])
        || ["branch", "bindingRevision", "commitSha", "treeSha"]
            .iter()
            .any(|&k| row_str(pin, k).is_none() || pin[k] != local[k])
    {
        return Err(source_conflict());
    }
    Ok(Some(pin))
}

struct ScopedBuild<'a> {
    pin: &'a Value,
    attempt: &'a str,
    declaration: &'a Value,
    row: &'a Value,
}

fn ambiguous_write(error: &crate::CloudError, scoped: bool) -> bool {
    matches!(error.status, 0 | 502..=504)
        || (scoped && matches!(error.status, 408 | 500..=599))
        || matches!(
            error.code.as_str(),
            "cloud_unreachable"
                | "unreadable_response"
                | "deploy_outcome_unknown"
                | "http_502"
                | "http_503"
                | "http_504"
        )
}

fn unknown_deploy() -> OpError {
    OpError::unknown(
        "deploy_outcome_unknown",
        "Could not confirm publication. Check deployment status before retrying.",
    )
    .with_next(crate::next_cmd("show"))
}

impl ScopedBuild<'_> {
    fn pilot(&self) -> bool {
        self.row["environmentMode"] == "pilot"
    }

    fn matches_pilot(&self, published: &Value) -> bool {
        published["deploymentKind"] == "pilot"
            && published["id"] == self.pin["appId"]
            && published["appEnvironmentId"] == self.pin["appEnvironmentId"]
            && published["sourcePin"] == *self.pin
            && published["attemptId"] == self.attempt
            && published["fcStatus"] == "live"
            && published["status"] == "live"
            && published["releaseId"].is_null()
            && published["artifactDigest"].is_null()
    }

    fn matches_publication(&self, receipt: &Value, digest: &Value) -> bool {
        receipt["appEnvironmentId"] == self.pin["appEnvironmentId"]
            && receipt["attemptId"] == self.attempt
            && receipt["artifactDigest"] == *digest
            && receipt["status"] == "live"
            && (receipt["fcStatus"].is_null() || receipt["fcStatus"] == "live")
            && (receipt["deployProgress"]["attemptId"].is_null()
                || receipt["deployProgress"]["attemptId"] == self.attempt)
            && (receipt["id"].is_null() || receipt["id"] == self.pin["appId"])
            && receipt["releaseId"]
                .as_str()
                .and_then(|s| uuid::Uuid::parse_str(s).ok())
                .is_some_and(|id| !id.is_nil())
    }

    fn check_handle(&self, started: &Value, handle: &DeployHandle) -> Result<(), OpError> {
        let env = row_str(self.pin, "appEnvironmentId").ok_or_else(source_conflict)?;
        let app = row_str(self.pin, "appId").ok_or_else(source_conflict)?;
        if started["sourcePin"] != *self.pin
            || self.pilot() != (started["deploymentKind"] == "pilot")
            || uuid::Uuid::parse_str(self.attempt).is_err()
        {
            return Err(source_conflict());
        }
        let container = self.declaration["build"]["kind"] == "container";
        match handle {
            DeployHandle::Upload(url) if !container => {
                let key = row_str(started, "ossObjectName").ok_or_else(source_conflict)?;
                let attempt = self.attempt;
                if (key == format!("env-deployments/{env}/{attempt}/code.zip")
                    || key == format!("apps/{app}/deploys/{attempt}/code.zip"))
                    && url.starts_with("https://")
                    && url
                        .split('?')
                        .next()
                        .is_some_and(|s| s.ends_with(&format!("/{key}")))
                {
                    return Ok(());
                }
            }
            DeployHandle::Push(image) if container && started["presignedPut"].is_null() => {
                let tag = format!(
                    ":e{}-d{}",
                    env.replace('-', ""),
                    self.attempt.replace('-', "")
                );
                if row_str(image, "reference").is_some_and(|s| s.ends_with(&tag)) {
                    return Ok(());
                }
            }
            _ => {}
        }
        Err(source_conflict())
    }

    fn check_receipt(&self, build: &Value) -> Result<(), OpError> {
        let proof = &build["buildProof"];
        if build["sourcePin"] != *self.pin
            || build["attemptId"] != self.attempt
            || build["declaration"] != *self.declaration
            || !proof.as_object().is_some_and(|p| p.len() == 6)
            || proof["treeSha"] != self.pin["treeSha"]
            || proof["commitSha"] != self.pin["commitSha"]
            || [
                "artifactDigest",
                "migrationDigest",
                "declarationDigest",
                "buildInputDigest",
            ]
            .iter()
            .any(|&k| {
                !proof[k]
                    .as_str()
                    .and_then(|s| s.strip_prefix("sha256:"))
                    .is_some_and(|s| is_lower_hex(s, 64))
            })
        {
            return Err(source_conflict());
        }
        Ok(())
    }
}

impl AppOps<'_> {
    /// The checkout's required build-and-start declaration.
    async fn app_manifest(&self, app_id: &str, team_id: &str) -> Result<Value, OpError> {
        let out = self
            .daemon
            .manifest(app_id, team_id)
            .await
            .map_err(|e| {
                if e.unreachable {
                    OpError::daemon_down("The local amuxd is not reachable, so the app's build + start declaration cannot be read.")
                } else {
                    declaration_error(&e)
                }
            })?;
        if out.get("declaration").is_none() {
            return Err(OpError::from(
                "The daemon returned no build + start declaration.",
            ));
        }
        Ok(out)
    }

    /// Everything after `/deploy` has minted the upload handle: credential the
    /// build, run it, hand the credential back, publish.
    #[allow(clippy::too_many_arguments)]
    async fn finish_deploy(
        &self,
        app_id: &str,
        team_id: &str,
        via_gitea: bool,
        git_commit_sha: Option<String>,
        revision: &str,
        deploy_token: &str,
        handle: &DeployHandle,
        scoped: Option<ScopedBuild<'_>>,
    ) -> Result<Value, OpError> {
        let credential = if via_gitea {
            Some(mint_git_credential(self, app_id).await?)
        } else {
            None
        };

        let mut build_body = json!({
            "appId": app_id,
            "teamId": team_id,
            "revision": revision,
        });
        if let Some(scope) = &scoped {
            build_body["sourcePin"] = scope.pin.clone();
            build_body["attemptId"] = json!(scope.attempt);
            build_body["expectedDeclaration"] = scope.declaration.clone();
            build_body["gitCommitSha"] = json!(revision);
            build_body["gitRemoteUrl"] = scope.row["gitRemoteUrl"].clone();
        }
        match handle {
            DeployHandle::Upload(url) => build_body["presignedPut"] = json!(url),
            DeployHandle::Push(image) => build_body["image"] = image.clone(),
        }
        if let Some(cred) = &credential {
            build_body["gitRemoteUrl"] = json!(cred.remote_url);
            build_body["deployKeyPem"] = json!(cred.private_key_pem);
            if let Some(url) = &cred.git_http_url {
                build_body["gitHttpUrl"] = json!(url);
            }
            if let Some(sha) = &git_commit_sha {
                build_body["gitCommitSha"] = json!(sha);
            }
        }

        // 20 minutes for an archive: the daemon allows a `pnpm install` plus a
        // 10-minute `pnpm build`, and a client timeout shorter than the work it
        // waits on turns a slow build into a phantom failure — one that has
        // already uploaded the artifact. A container build cross-compiles for
        // linux/amd64 through emulation and then pushes an image; the daemon's
        // own bounds (30 + 15) are what should decide.
        let build_timeout = match handle {
            DeployHandle::Upload(_) => Duration::from_secs(20 * 60),
            DeployHandle::Push(_) => Duration::from_secs(50 * 60),
        };
        let build = self.daemon.build(&build_body, build_timeout).await;

        // The daemon only needs the key for the fetch inside the build; hand it
        // back whether that succeeded or not, exactly as the desktop's
        // `finally` does.
        if let Some(cred) = &credential {
            return_git_credential(self, app_id, cred.deploy_key_id).await;
        }
        let build = build.map_err(|e| {
            if e.unreachable {
                OpError::daemon_down(
                    "The local amuxd is not connected, so nothing can build this app.",
                )
            } else if scoped.is_some() {
                OpError::conflict("build_failed", "Scoped build failed. Check the build command, source and dependencies locally.")
            } else {
                OpError::new(
                    crate::ErrorKind::Conflict,
                    "build_failed",
                    format!("Daemon build failed: {}", daemon_error_text(&e)),
                )
            }
        })?;
        let declaration = build
            .get("declaration")
            .ok_or("The daemon build response did not include the build + start declaration.")?;
        if row_str(&build, "revision") != Some(revision)
            || ((via_gitea || scoped.is_some())
                && row_str(&build, "gitCommitSha") != Some(revision))
        {
            return Err(OpError::conflict(
                "revision_drift",
                "daemon built a different revision than preflight; publish stopped",
            ));
        }
        require_artifact_verification(&build, revision)?;

        // Forward the SHA verified by the daemon against the pinned revision.
        let built_sha = row_str(&build, "gitCommitSha")
            .map(str::to_string)
            .or(git_commit_sha);

        let mut finalize_body = json!({ "deployToken": deploy_token, "revision": revision });
        if let Some(scope) = &scoped {
            scope.check_receipt(&build)?;
            self.check_remote_pin(app_id, scope.pin).await?;
            if scope.pilot() {
                finalize_body["deploymentKind"] = json!("pilot");
            }
            finalize_body["sourcePin"] = scope.pin.clone();
            finalize_body["attemptId"] = json!(scope.attempt);
            finalize_body["buildProof"] = build["buildProof"].clone();
        }
        if let Some(sha) = built_sha {
            finalize_body["gitCommitSha"] = json!(sha);
        }
        // What the app declared, and — for a container app — the image that
        // build actually pushed, so the deploy finalizes on the app's own
        // declaration rather than the built-in contract.
        finalize_body["declaration"] = declaration.clone();
        finalize_body["artifactVerification"] = build["artifactVerification"].clone();
        if let Some(image) = row_str(&build, "image") {
            finalize_body["image"] = json!(image);
        }
        // The checkout's migrations/*.sql at the revision just built. The
        // server runs them against the app's database before the new code goes
        // live, and a failing one stops the deploy with the old version still
        // serving.
        if let Some(migrations) = build.get("migrations").filter(|m| m.is_array()) {
            finalize_body["migrations"] = migrations.clone();
        }
        // Finalize provisions the schema and points the function at the
        // artifact. The UI waits for it with no timeout at all; giving up at a
        // 30 s client default reported a deploy the server went on to finish as
        // a failure, and wrote `deploy_error` over it.
        //
        // A proxy can return its own error code after forwarding the
        // request. Classify the transport status before converting to OpError.
        let result = self
            .cloud
            .send(
                Method::Post,
                &app_path(app_id, "/deploy/finalize"),
                Some(&finalize_body),
                Some(Duration::from_secs(5 * 60)),
            )
            .await;
        let published = match result {
            Err(e) if ambiguous_write(&e, scoped.is_some()) => {
                if scoped.is_none() {
                    return Err(unknown_deploy());
                }
                Value::Null
            }
            Err(e) => {
                return Err(OpError::from_cloud(
                    "Publishing the build (deploy finalize)",
                    &e,
                ))
            }
            Ok(value) => value,
        };
        let Some(scope) = scoped else {
            return Ok(published);
        };
        // A1 has no sealed receipt. Only its direct, matching response
        // confirms success. Never infer it from a later live app row.
        if scope.pilot() {
            return if scope.matches_pilot(&published) {
                Ok(published)
            } else {
                Err(unknown_deploy())
            };
        }
        let digest = &build["buildProof"]["artifactDigest"];
        if scope.matches_publication(&published, digest) {
            return Ok(published);
        }
        // Never replay a write or infer success from fcStatus. Only the exact
        // receipt on this environment can resolve a lost or malformed reply.
        if let Ok(mut detail) = self
            .get(&app_path(app_id, ""), "Checking the deployment receipt")
            .await
        {
            if detail["id"] == app_id
                && detail["appEnvironmentId"] == scope.pin["appEnvironmentId"]
                && detail["fcStatus"] == "live"
                && detail["deployProgress"]["attemptId"] == scope.attempt
                && scope.matches_publication(&detail["deploymentReceipt"], digest)
            {
                for key in ["attemptId", "artifactDigest", "status", "releaseId"] {
                    detail[key] = detail["deploymentReceipt"][key].clone();
                }
                return Ok(detail);
            }
        }
        Err(unknown_deploy())
    }

    /// Publish the app's checkout. Replies `{ ok, action: "deploy", app }`.
    ///
    /// A failure after `/deploy` must report `deploy_error` back: nothing
    /// server-side can observe that the local build never finished, and a row
    /// left at `awaiting_build` blocks every later deploy for 30 minutes.
    pub async fn deploy(&self, row: &Value, args: DeployArgs) -> Result<Value, OpError> {
        let deployed = self.run_deploy(row, args).await;
        // Refresh after success or a rejected attempt alike.
        self.host.app_changed(row);
        let published = deployed?;
        let mut out = json!({ "ok": true, "action": "deploy", "app": app_brief(&published) });
        if !row["appEnvironmentId"].is_null() {
            for field in [
                "deploymentKind",
                "appEnvironmentId",
                "attemptId",
                "releaseId",
                "artifactDigest",
                "status",
            ] {
                if let Some(value) = published.get(field) {
                    out[field] = value.clone();
                }
            }
        }
        Ok(out)
    }

    async fn check_remote_pin(&self, app_id: &str, pin: &Value) -> Result<(), OpError> {
        let head = self
            .get(
                &app_path(app_id, "/git-head"),
                "Checking the bound repository branch",
            )
            .await?;
        if head["sourcePin"] != *pin || head["sha"] != pin["commitSha"] {
            return Err(source_conflict());
        }
        Ok(())
    }

    async fn run_deploy(&self, row: &Value, args: DeployArgs) -> Result<Value, OpError> {
        let app_id = row_id(row)?;
        let team_id = row_str(row, "teamId").unwrap_or_default().to_string();
        let provision = row_str(row, "provisionStatus").unwrap_or_default();
        if provision != "ready" {
            return Err(OpError::conflict("app_not_ready", format!(
                "This app is not ready to deploy (provisionStatus={provision}). Its checkout has to be seeded first ({}).",
                crate::step("checkout reseed")
            )).with_next(crate::next_cmd("checkout reseed")));
        }
        let via_gitea = is_gitea_managed(row);

        // Scoped builds pin both GitHub and Gitea. Only an unscoped import
        // still identifies the checkout by its local content digest.
        let mut git_commit_sha: Option<String> = None;
        let pin = confirmed_source(row)?;
        if let Some(source) = pin {
            self.check_remote_pin(&app_id, source).await?;
            git_commit_sha = row_str(source, "commitSha").map(String::from);
        } else if via_gitea {
            let head = self
                .get(
                    &app_path(&app_id, "/git-head"),
                    "Reading the repository HEAD",
                )
                .await?;
            let sha = row_str(&head, "sha").ok_or_else(|| {
                OpError::conflict(
                    "no_repo_head",
                    "The app's Gitea repo has no HEAD — commit and push before deploying.",
                )
            })?;
            git_commit_sha = Some(sha.to_string());
        }

        // Read before the deploy is minted, not after: a container app is
        // handed a registry to push to and every other app a presigned URL to
        // upload to, and only the machine holding the checkout can say which.
        let manifest = self.app_manifest(&app_id, &team_id).await?;
        let declaration = &manifest["declaration"];
        row_str(&declaration["build"], "kind")
            .ok_or("The daemon's app declaration has no build.kind.")?;
        if git_commit_sha.is_some()
            && (manifest["clean"] != true
                || row_str(&manifest, "gitCommitSha") != git_commit_sha.as_deref())
        {
            let reason = match (
                manifest["clean"] == true,
                row_str(&manifest, "gitCommitSha") == git_commit_sha.as_deref(),
            ) {
                (true, _) => "The app checkout and remote repository are at different commits.",
                (false, true) => "The app checkout has uncommitted changes.",
                (false, false) => "The app checkout has uncommitted changes and is at a different commit from the remote repository.",
            };
            return Err(OpError::conflict(
                "checkout_not_pushed",
                format!("{reason} {DEPLOY_GIT_SYNC_HINT}"),
            ));
        }
        let revision = if git_commit_sha.is_some() {
            git_commit_sha.as_deref()
        } else {
            row_str(&manifest, "contentDigest")
        }
        .ok_or("The daemon manifest did not include a source revision.")?
        .to_string();
        let mut start_body = json!({ "revision": revision, "declaration": declaration, "migrationIntent": args.migration_intent });
        if let Some(sha) = &git_commit_sha {
            start_body["gitCommitSha"] = json!(sha);
        }
        if let Some(source) = pin {
            if row["environmentMode"] == "pilot" {
                start_body["deploymentKind"] = json!("pilot");
            }
            start_body["sourcePin"] = source.clone();
        }
        let preflight = self
            .cloud
            .send(
                Method::Post,
                &app_path(&app_id, "/deploy/preflight"),
                Some(&start_body),
                Some(Duration::from_secs(60)),
            )
            .await
            .map_err(|e| {
                if let Some(source) = pin.filter(|_| ambiguous_write(&e, true)) {
                    let env = row_str(source, "appEnvironmentId").unwrap_or_default();
                    unknown_deploy().with_next(crate::next_cmd(&format!(
                        "show --id {app_id} --environment-id {env}"
                    )))
                } else {
                    explain_deploy_head_conflict(OpError::from_cloud(
                        "Checking deployment configuration",
                        &e,
                    ))
                }
            })?;
        let preflight_token = row_str(&preflight, "token").ok_or("preflight returned no token")?;
        let mut build_started = false;
        let mut failure_token = preflight_token.to_string();
        let attempt_id = if let Some(source) = pin {
            let attempt = row_str(&preflight, "attemptId").ok_or_else(source_conflict)?;
            let id = uuid::Uuid::parse_str(attempt).map_err(|_| source_conflict())?;
            if id.is_nil()
                || preflight["sourcePin"] != *source
                || (row["environmentMode"] == "pilot") != (preflight["deploymentKind"] == "pilot")
            {
                return Err(source_conflict());
            }
            self.host.deployment_attempt(id);
            start_body["attemptId"] = json!(attempt);
            Some(attempt)
        } else {
            None
        };
        let result = async {
            // Absent keeps whatever domain the app is on; only a yes is sent.
            if args.use_app_code_domain {
                start_body["useAppCodeDomain"] = json!(true);
            }
            start_body["preflightToken"] = json!(preflight_token);
            let started = self
                .cloud
                .send(
                    Method::Post,
                    &app_path(&app_id, "/deploy"),
                    Some(&start_body),
                    Some(Duration::from_secs(60)),
                )
                .await
                .map_err(|e| {
                    if pin.is_some() && ambiguous_write(&e, true) {
                        unknown_deploy()
                    } else {
                        explain_deploy_head_conflict(OpError::from_cloud(
                            "Starting the deploy (requires release permission)",
                            &e,
                        ))
                    }
                })?;
            let deploy_token = row_str(&started, "deployToken")
                .unwrap_or_default()
                .to_string();
            if let Some(attempt) = attempt_id {
                // A missing or alien handle must never authorize cleanup.
                if started["attemptId"] != attempt || deploy_token.is_empty() {
                    return Err(unknown_deploy());
                }
                failure_token = deploy_token.clone();
            }
            build_started = true;
            let handle = match started.get("image").filter(|v| v.is_object()) {
                Some(image) => DeployHandle::Push(image.clone()),
                None => {
                    let url = row_str(&started, "presignedPut").unwrap_or_default();
                    if url.is_empty() {
                        return Err(OpError::from("deploy start returned no upload handle"));
                    }
                    DeployHandle::Upload(url.to_string())
                }
            };
            if deploy_token.is_empty() {
                return Err(OpError::from("deploy start returned no deploy token"));
            }

            let scoped = if let Some(pin) = pin {
                let scope = ScopedBuild {
                    pin,
                    attempt: attempt_id.ok_or_else(source_conflict)?,
                    declaration,
                    row,
                };
                scope.check_handle(&started, &handle)?;
                Some(scope)
            } else {
                None
            };
            self.finish_deploy(
                &app_id,
                &team_id,
                via_gitea,
                git_commit_sha,
                &revision,
                &deploy_token,
                &handle,
                scoped,
            )
            .await
        }
        .await;
        // An outcome nobody knows is not reported as a failure: that would
        // write `deploy_error` over a deploy the server may have finished.
        if let Some(reason) = result
            .as_ref()
            .err()
            .filter(|e| e.kind != crate::ErrorKind::Unknown)
        {
            // The PATCH schema takes a string. Never send provider text,
            // command arguments or build output from a scoped attempt.
            let reason = if pin.is_some() {
                match reason.code.as_str() {
                    "build_failed" => "build_failed: Scoped build failed.",
                    "app_source_conflict" | "revision_drift" => {
                        "app_source_conflict: Deployment evidence changed."
                    }
                    "artifact_verification_unknown" => {
                        "artifact_verification_unknown: Artifact verification incomplete."
                    }
                    _ => "deploy_failed: Deployment could not be completed.",
                }
                .to_owned()
            } else {
                redact_deploy_secrets(&reason.message)
            };
            let (method, path, mut body) =
                deploy_failure_request(&failure_token, build_started, &reason);
            if let Some(attempt) = attempt_id {
                body["attemptId"] = json!(attempt);
            }
            let _ = self
                .cloud
                .send(
                    method,
                    &app_path(&app_id, path),
                    Some(&body),
                    Some(Duration::from_secs(10)),
                )
                .await;
        }
        result.map_err(|mut e| {
            if let Some(attempt) = attempt_id.filter(|_| e.kind == crate::ErrorKind::Unknown) {
                let env = row_str(row, "appEnvironmentId").unwrap_or_default();
                e.next = Some(crate::next_cmd(&format!(
                    "show --id {app_id} --environment-id {env}"
                )));
                e.message = format!(
                    "Could not confirm deployment attempt {attempt}. Check its receipt before retrying."
                );
            }
            OpError {
                message: redact_deploy_secrets(&e.message),
                ..e
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{FakeCloud, FakeDaemon, TestHost};
    use crate::DaemonError;

    #[test]
    fn approval_cancellation_only_withdraws_preflight() {
        let (method, path, body) =
            deploy_failure_request("shared-token", false, "approval timed out");
        assert_eq!(method, Method::Delete);
        assert_eq!(path, "/deploy/preflight");
        assert_eq!(body, json!({"deployToken": "shared-token"}));
        let (method, path, body) = deploy_failure_request("shared-token", true, "build failed");
        assert_eq!(method, Method::Patch);
        assert_eq!(path, "");
        assert_eq!(
            body,
            json!({"deployToken": "shared-token", "fcStatus": "deploy_error", "deployError": "build failed"})
        );
    }

    #[test]
    fn unknown_or_missing_artifact_verification_cannot_finalize() {
        for build in [
            json!({"artifactVerification":{"status":"unknown","unknownFiles":["native.so"]}}),
            json!({}),
        ] {
            let error = require_artifact_verification(&build, "abc").unwrap_err();
            assert!(
                error.contains("artifact_verification_unknown") && error.contains("Linux/x86_64"),
                "{error}"
            );
        }
        assert!(require_artifact_verification(&json!({"artifactVerification":{"status":"checked", "revision":"abc", "unknownFiles":[]}}), "abc").is_ok());
        assert!(require_artifact_verification(&json!({"artifactVerification":{"status":"checked", "revision":"other", "unknownFiles":[]}}), "abc").is_err());
    }

    /// An imported app: no Gitea leg, the revision is the content digest.
    fn imported_row() -> Value {
        json!({ "id": "a1", "teamId": "t1", "provisionStatus": "ready", "gitAuthKind": Value::Null })
    }

    fn deploy_world() -> (FakeCloud, FakeDaemon) {
        let cloud = FakeCloud::default();
        cloud.reply(
            Method::Post,
            "/v1/apps/a1/deploy/preflight",
            json!({ "token": "pf-1", "preview": {} }),
        );
        cloud.reply(
            Method::Post,
            "/v1/apps/a1/deploy",
            json!({ "deployToken": "pf-1", "presignedPut": "https://oss/put?Signature=s" }),
        );
        cloud.reply(
            Method::Post,
            "/v1/apps/a1/deploy/finalize",
            json!({ "id": "a1", "fcStatus": "live", "publicUrl": "https://a1.apps" }),
        );
        let daemon = FakeDaemon::default();
        *daemon.manifest.lock().unwrap() = Some(json!({
            "declaration": { "build": { "kind": "node" }, "start": {} },
            "clean": true, "contentDigest": "sha256:d",
        }));
        (cloud, daemon)
    }

    #[tokio::test]
    async fn the_builds_migrations_travel_to_finalize_and_none_sends_nothing() {
        let migrations = json!([{ "name": "0001_tasks.sql", "sql": "create table t (id int);" }]);
        for (reported, expected) in [(Some(migrations.clone()), Some(migrations)), (None, None)] {
            let (cloud, daemon) = deploy_world();
            let mut build = json!({
                "declaration": { "build": { "kind": "node" } },
                "revision": "sha256:d",
                "artifactVerification": { "status": "checked", "revision": "sha256:d", "unknownFiles": [] },
            });
            if let Some(m) = reported {
                build["migrations"] = m;
            }
            *daemon.build.lock().unwrap() = Some(Ok(build));
            let host = TestHost;
            let ops = AppOps::new(&cloud, &daemon, &host);
            ops.deploy(&imported_row(), DeployArgs::default())
                .await
                .unwrap();
            let finalize = cloud.calls_to(Method::Post, "/v1/apps/a1/deploy/finalize");
            assert_eq!(
                finalize[0].as_ref().unwrap().get("migrations"),
                expected.as_ref()
            );
        }
    }

    #[test]
    fn a_missing_declaration_names_the_static_template_and_runtime() {
        let err = declaration_error(&DaemonError {
            unreachable: false,
            message: "teamclu.app.json is required; add e.g. {}".into(),
        });
        assert_eq!(err.code, "declaration_missing");
        assert!(
            err.contains("`amuxd app create <name> --type static_web`"),
            "{err:?}"
        );
        assert!(!err.contains("docs/specs"), "{err:?}");
        assert_eq!(err.next.as_deref(), Some("amuxd app runtime"));
        let bad = declaration_error(&DaemonError {
            unreachable: false,
            message: "invalid teamclu.app.json: expected value at line 1".into(),
        });
        assert_eq!(bad.code, "declaration_unreadable");
        assert!(bad.contains("line 1"));
    }

    /// A gateway timeout at finalize is not a failure: finalize may have gone
    /// on to publish. Unknown, and no `deploy_error` written over it.
    #[tokio::test]
    async fn a_gateway_timeout_at_finalize_is_an_unknown_outcome() {
        let (cloud, daemon) = deploy_world();
        *daemon.build.lock().unwrap() = Some(Ok(json!({
            "declaration": { "build": { "kind": "node" } },
            "revision": "sha256:d",
            "artifactVerification": { "status": "checked", "revision": "sha256:d", "unknownFiles": [] },
        })));
        cloud.fail(
            Method::Post,
            "/v1/apps/a1/deploy/finalize",
            504,
            "Gateway Timeout",
        );
        let host = TestHost;
        let ops = AppOps::new(&cloud, &daemon, &host);
        let err = ops
            .deploy(&imported_row(), DeployArgs::default())
            .await
            .unwrap_err();
        assert_eq!(err.kind, crate::ErrorKind::Unknown, "{err:?}");
        assert_eq!(err.next.as_deref(), Some("amuxd app show"));
        let reported = cloud.calls_to(Method::Patch, "/v1/apps/a1");
        assert!(
            reported
                .iter()
                .all(|b| b.as_ref().and_then(|b| b.get("fcStatus")) != Some(&json!("deploy_error"))),
            "{reported:?}"
        );
    }

    #[tokio::test]
    async fn an_imported_app_deploys_its_checkout_end_to_end() {
        let (cloud, daemon) = deploy_world();
        *daemon.build.lock().unwrap() = Some(Ok(json!({
            "declaration": { "build": { "kind": "node" } },
            "revision": "sha256:d",
            "artifactVerification": { "status": "checked", "revision": "sha256:d", "unknownFiles": [] },
        })));
        let host = TestHost;
        let ops = AppOps::new(&cloud, &daemon, &host);

        let out = ops
            .deploy(&imported_row(), DeployArgs::default())
            .await
            .unwrap();
        assert_eq!(out["app"]["url"], "https://a1.apps");
        let build = daemon.builds.lock().unwrap()[0].clone();
        assert_eq!(build["presignedPut"], "https://oss/put?Signature=s");
        assert!(build.get("deployKeyPem").is_none());
        let finalize = cloud.calls_to(Method::Post, "/v1/apps/a1/deploy/finalize");
        assert_eq!(
            finalize[0].as_ref().unwrap()["declaration"]["build"]["kind"],
            "node"
        );
        assert_eq!(
            finalize[0].as_ref().unwrap()["artifactVerification"]["revision"],
            "sha256:d"
        );
        // Nobody asked to switch domains, so the field is not sent at all:
        // absent is what keeps the app on the domain it already has.
        let started = cloud.calls_to(Method::Post, "/v1/apps/a1/deploy");
        assert!(started[0]
            .as_ref()
            .unwrap()
            .get("useAppCodeDomain")
            .is_none());
    }

    #[tokio::test]
    async fn a_requested_domain_switch_rides_on_the_deploy_start() {
        let (cloud, daemon) = deploy_world();
        *daemon.build.lock().unwrap() = Some(Ok(json!({
            "declaration": { "build": { "kind": "node" } },
            "revision": "sha256:d",
            "artifactVerification": { "status": "checked", "revision": "sha256:d", "unknownFiles": [] },
        })));
        let host = TestHost;
        let ops = AppOps::new(&cloud, &daemon, &host);
        let args = DeployArgs {
            use_app_code_domain: true,
            ..DeployArgs::default()
        };
        ops.deploy(&imported_row(), args).await.unwrap();
        let started = cloud.calls_to(Method::Post, "/v1/apps/a1/deploy");
        assert_eq!(started[0].as_ref().unwrap()["useAppCodeDomain"], true);
    }

    #[tokio::test]
    async fn a_failed_build_is_written_back_without_the_upload_url() {
        let (cloud, daemon) = deploy_world();
        cloud.reply(Method::Patch, "/v1/apps/a1", json!({}));
        *daemon.build.lock().unwrap() = Some(Err(DaemonError::failed(
            "PUT https://oss/put?Signature=s returned 403",
        )));
        let host = TestHost;
        let ops = AppOps::new(&cloud, &daemon, &host);

        let err = ops
            .deploy(&imported_row(), DeployArgs::default())
            .await
            .unwrap_err();
        assert!(!err.contains("Signature="), "{err}");
        let patch = cloud.calls_to(Method::Patch, "/v1/apps/a1");
        let body = patch[0].as_ref().unwrap();
        assert_eq!(body["fcStatus"], "deploy_error");
        assert!(!body["deployError"].as_str().unwrap().contains("Signature="));
    }

    #[tokio::test]
    async fn an_unseeded_app_is_refused_with_the_next_step() {
        let cloud = FakeCloud::default();
        let daemon = FakeDaemon::default();
        let host = TestHost;
        let ops = AppOps::new(&cloud, &daemon, &host);
        let row = json!({ "id": "a1", "provisionStatus": "pending" });
        let err = ops.deploy(&row, DeployArgs::default()).await.unwrap_err();
        assert!(err.contains("`amuxd app checkout reseed`"), "{err}");
    }
}

#[cfg(test)]
#[tokio::test]
async fn b2_artifact_never_deploys_unconfirmed_multi_environment_source() {
    use crate::test_support::{FakeCloud, FakeDaemon, TestHost};
    let cloud = FakeCloud::default();
    let daemon = FakeDaemon::default();
    let ops = AppOps::new(&cloud, &daemon, &TestHost);
    let row = json!({"id":"a1","teamId":"t1","provisionStatus":"ready","appEnvironmentId":"e1","gitAuthKind":"gitea_deploy_key"});
    assert_eq!(
        ops.deploy(&row, DeployArgs::default())
            .await
            .unwrap_err()
            .code,
        "app_source_conflict"
    );
    assert!(cloud.calls.lock().unwrap().is_empty());
}

#[cfg(test)]
#[tokio::test]
async fn b2_artifact_scoped_deploy_only_finalizes_matching_proof() {
    use crate::test_support::{FakeCloud, FakeDaemon, TestHost};
    use crate::{EnvironmentCloud, EnvironmentTarget};
    let app = uuid::Uuid::from_u128(1);
    let env = uuid::Uuid::from_u128(2);
    let target = EnvironmentTarget {
        app_id: app,
        app_environment_id: env,
    };
    let attempt = uuid::Uuid::from_u128(3);
    let sha = "a".repeat(40);
    let tree = "b".repeat(40);
    let pin = json!({"appId":app,"appEnvironmentId":env,"branch":"test","repositoryId":"github:123","commitSha":sha,"treeSha":tree,"bindingRevision":"7"});
    let row = json!({"id":app,"teamId":"t","appEnvironmentId":env,"gitRemoteUrl":"https://github.com/example/app","provisionStatus":"ready","sourcePin":pin,
        "workSource":{"clean":true,"branch":"test","commitSha":sha,"treeSha":tree,"bindingRevision":"7"}});
    let path = |suffix: &str| format!("/v1/apps/{app}{suffix}?appEnvironmentId={env}");
    for case in [
        "pilot",
        "final_pilot_downgrade",
        "recovered",
        "final_stale",
        "final_sibling",
        "final_replaced",
        "final_pending",
        "final_contradiction",
        "preflight_lost",
        "final_500",
        "final_502",
        "prepare_rejected",
        "prepare_lost",
        "preflight_stale",
        "alien_attempt",
        "build_error",
        "final_503",
        "final_504",
        "final_attempt",
        "final_environment",
        "final_digest",
        "final_release",
        "final_status",
        "final_missing",
        "success",
        "branch",
        "environment",
        "attempt",
        "artifact",
        "drift",
        "legacy",
    ] {
        let cloud = FakeCloud::default();
        let scoped = EnvironmentCloud {
            inner: &cloud,
            target: Some(&target),
        };
        let daemon = FakeDaemon::default();
        let ops = AppOps::new(&scoped, &daemon, &TestHost);
        let mut row = row.clone();
        let pilot = case == "pilot";
        row["environmentMode"] = json!(if pilot { "pilot" } else { "multi" });
        let mut next = pin.clone();
        if case == "drift" {
            next["bindingRevision"] = json!("8");
        }
        cloud.reply_in_turn(
            Method::Get,
            &path("/git-head"),
            vec![
                json!({"sourcePin":pin,"sha":sha}),
                json!({"sourcePin":next,"sha":sha}),
            ],
        );
        cloud.reply(
            Method::Post,
            &path("/deploy/preflight"),
            json!({"deploymentKind":if pilot {json!("pilot")} else {Value::Null},"token":"preflight","attemptId":attempt,"sourcePin":if case=="preflight_stale" { Value::Null } else {pin.clone()} }),
        );
        if case == "preflight_lost" {
            cloud.fail(Method::Post, &path("/deploy/preflight"), 504, "lost reply");
        }
        let key = format!("env-deployments/{env}/{attempt}/code.zip");
        let mut prepare = json!({"deployToken":"deploy","sourcePin":pin,"attemptId":attempt,"ossObjectName":key,"presignedPut":format!("https://example.org/{key}?signed")});
        if pilot {
            prepare["deploymentKind"] = json!("pilot");
        }
        match case {
            "branch" => prepare["sourcePin"]["branch"] = json!("prod"),
            "environment" => {
                prepare["ossObjectName"] =
                    json!(format!("env-deployments/{app}/{attempt}/code.zip"))
            }
            "alien_attempt" => prepare["attemptId"] = json!(app),
            "legacy" => prepare["attemptId"] = Value::Null,
            _ => {}
        }
        cloud.reply(Method::Post, &path("/deploy"), prepare);
        if case.starts_with("prepare_") {
            cloud.fail(
                Method::Post,
                &path("/deploy"),
                if case == "prepare_lost" { 504 } else { 403 },
                r#"{"error":{"code":"forbidden"}}"#,
            );
        }
        let digest = format!("sha256:{}", "e".repeat(64));
        let mut live = json!({"id":app,"fcStatus":"live","appEnvironmentId":env,"status":"live","attemptId":attempt,"artifactDigest":digest,"releaseId":uuid::Uuid::from_u128(4)});
        match case {
            "pilot" | "final_pilot_downgrade" => {
                live = json!({"id":app,"fcStatus":"live","appEnvironmentId":env,"status":"live","attemptId":attempt,"deploymentKind":"pilot","sourcePin":pin});
            }
            "final_attempt" => live["attemptId"] = json!(app),
            "final_environment" => live["appEnvironmentId"] = json!(app),
            "final_digest" => live["artifactDigest"] = json!("bad"),
            "final_release" => live["releaseId"] = json!("invalid"),
            "final_status" => live["status"] = json!("deploying"),
            "final_contradiction" => live["fcStatus"] = json!("deploying"),
            "final_missing" => live = Value::Null,
            _ => {}
        }
        cloud.reply(Method::Post, &path("/deploy/finalize"), live.clone());
        if let Some(status) = case
            .strip_prefix("final_")
            .and_then(|v| v.parse::<u16>().ok())
        {
            cloud.fail(
                Method::Post,
                &path("/deploy/finalize"),
                status,
                r#"{"error":{"code":"provider_timed_out","message":"test-sentinel-4301"}}"#,
            );
        }
        if matches!(
            case,
            "recovered" | "final_stale" | "final_sibling" | "final_replaced" | "final_pending"
        ) {
            cloud.fail(
                Method::Post,
                &path("/deploy/finalize"),
                409,
                r#"{"error":{"code":"deploy_outcome_unknown"}}"#,
            );
            let mut detail = json!({"id":app,"appEnvironmentId":env,"fcStatus":"live","deployProgress":{"attemptId":attempt},"deploymentReceipt":live});
            if case == "final_stale" {
                detail["deploymentReceipt"]["attemptId"] = json!(app);
            }
            if case == "final_sibling" {
                detail["appEnvironmentId"] = json!(app);
            }
            if case == "final_replaced" {
                detail["deployProgress"]["attemptId"] = json!(app);
            }
            if case == "final_pending" {
                detail["fcStatus"] = json!("deploying");
            }
            cloud.reply(Method::Get, &path(""), detail);
        }
        let decl = json!({"build":{"kind":"node"}});
        *daemon.manifest.lock().unwrap() =
            Some(json!({"declaration":decl,"clean":true,"gitCommitSha":sha}));
        let proof = json!({"commitSha":sha,"treeSha":tree,"buildInputDigest":digest,"declarationDigest":digest,"migrationDigest":digest,"artifactDigest":digest});
        let mut receipt = json!({"sourcePin":pin,"attemptId":attempt,"revision":sha,"gitCommitSha":sha,"declaration":decl,"buildProof":proof,
            "artifactVerification":{"status":"checked","revision":sha,"unknownFiles":[]}});
        if case == "artifact" {
            receipt["buildProof"]["artifactDigest"] = json!("");
        }
        if case == "attempt" {
            receipt["attemptId"] = json!(env);
        }
        *daemon.build.lock().unwrap() = Some(if case == "build_error" {
            Err(crate::DaemonError::failed("sh -c test-sentinel-4301"))
        } else {
            Ok(receipt)
        });
        let result = ops.deploy(&row, DeployArgs::default()).await;
        let calls = cloud.calls_to(Method::Post, &path("/deploy/finalize"));
        if matches!(
            case,
            "preflight_lost"
                | "preflight_stale"
                | "prepare_lost"
                | "prepare_rejected"
                | "alien_attempt"
                | "legacy"
        ) {
            let error = result.unwrap_err();
            assert!(calls.is_empty());
            assert!(daemon.builds.lock().unwrap().is_empty());
            assert!(cloud.calls_to(Method::Patch, &path("")).is_empty());
            let cancels = cloud.calls_to(Method::Delete, &path("/deploy/preflight"));
            if case == "prepare_rejected" {
                assert_eq!(error.code, "forbidden");
                assert_eq!(
                    cancels,
                    vec![Some(json!({"deployToken":"preflight","attemptId":attempt}))]
                );
            } else {
                assert!(cancels.is_empty());
                if case == "preflight_stale" {
                    assert!(cloud.calls_to(Method::Post, &path("/deploy")).is_empty());
                } else {
                    assert_eq!(error.code, "deploy_outcome_unknown");
                    assert!(!error.retryable);
                }
            }
        } else if case == "build_error" {
            let error = result.unwrap_err();
            assert_eq!(error.code, "build_failed");
            let patches = cloud.calls_to(Method::Patch, &path(""));
            assert_eq!(patches.len(), 1);
            assert_eq!(
                patches[0].as_ref().unwrap()["attemptId"],
                attempt.to_string()
            );
            assert!(!patches[0]
                .as_ref()
                .unwrap()
                .to_string()
                .contains("test-sentinel-4301"));
            assert!(!error.to_json().to_string().contains("test-sentinel-4301"));
        } else if case.starts_with("final_") {
            let error = result.unwrap_err();
            assert_eq!(error.code, "deploy_outcome_unknown", "{case}");
            assert!(!error.retryable);
            assert!(!error.to_json().to_string().contains("test-sentinel-4301"));
            assert!(cloud.calls_to(Method::Patch, &path("")).is_empty());
            assert_eq!(calls.len(), 1);
            assert_eq!(cloud.calls_to(Method::Get, &path("")).len(), 1);
        } else if matches!(case, "success" | "recovered" | "pilot") {
            assert_eq!(daemon.builds.lock().unwrap().len(), 1);
            assert_eq!(calls.len(), 1);
            assert_eq!(
                cloud.calls_to(Method::Get, &path("")).len(),
                usize::from(case == "recovered")
            );
            assert!(cloud.calls_to(Method::Patch, &path("")).is_empty());
            assert_eq!(
                cloud.calls_to(Method::Post, &path("/deploy"))[0]
                    .as_ref()
                    .unwrap()["attemptId"],
                attempt.to_string()
            );
            let out = result.unwrap();
            if pilot {
                assert_eq!(out["deploymentKind"], "pilot");
                assert!(out.get("releaseId").is_none());
                for route in ["/deploy/preflight", "/deploy", "/deploy/finalize"] {
                    assert_eq!(
                        cloud.calls_to(Method::Post, &path(route))[0]
                            .as_ref()
                            .unwrap()["deploymentKind"],
                        "pilot"
                    );
                }
            }
            for key in [
                "attemptId",
                "releaseId",
                "appEnvironmentId",
                "artifactDigest",
                "status",
            ] {
                assert_eq!(out[key], live[key]);
            }
            let body = calls[0].as_ref().unwrap();
            assert_eq!(body["buildProof"], proof);
            assert_eq!(body["sourcePin"], pin);
            assert_eq!(body["attemptId"], attempt.to_string());
            assert!(body.get("appEnvironmentId").is_none());
            assert_eq!(daemon.builds.lock().unwrap()[0]["sourcePin"], pin);
            for route in ["/deploy/preflight", "/deploy"] {
                assert_eq!(
                    cloud.calls_to(Method::Post, &path(route))[0]
                        .as_ref()
                        .unwrap()["sourcePin"],
                    pin
                );
            }
        } else {
            assert_eq!(result.unwrap_err().code, "app_source_conflict", "{case}");
            assert!(calls.is_empty());
            assert_eq!(
                cloud.calls_to(Method::Patch, &path(""))[0]
                    .as_ref()
                    .unwrap()["deployToken"],
                "deploy"
            );
            if matches!(case, "environment" | "branch") {
                assert!(daemon.builds.lock().unwrap().is_empty());
            }
        }
    }
}
