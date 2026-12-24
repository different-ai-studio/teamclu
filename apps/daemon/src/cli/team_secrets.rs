//! `amuxd team secrets` — provision team-share credentials on a daemon that has
//! no desktop app to push them over `POST /v1/team/secrets`.
//!
//! Writes the same store the HTTP path does (`~/.amuxd/team-secrets/<id>.enc`),
//! offline: the daemon need not be running, and a running daemon picks the
//! secrets up on its next sync tick without a reload signal.

use serde_json::{json, Value};

use crate::config::DaemonConfig;
use crate::sync::secret_store::{validate_team_secret, SecretStore, TeamSecrets};

use super::envelope::{emit, error_envelope, success, usage};
use super::{
    TeamAction, TeamArgs, TeamConflictsAction, TeamDocumentsAction, TeamFileAction,
    TeamSecretsAction, TeamSyncAction,
};

/// Run one command; returns the process exit status. Output: the
/// `amuxd app` contract.
pub fn run(args: TeamArgs) -> anyhow::Result<i32> {
    let envelope = match args.action {
        TeamAction::Sync { action: None } => return sync(&args.output),
        TeamAction::Sync {
            action: Some(TeamSyncAction::Status { team_id }),
        } => {
            return team_get(
                &args.output,
                "/v1/team/sync/status",
                team_id.as_deref(),
                &[],
            )
        }
        TeamAction::Documents(TeamDocumentsAction::Ls { team_id }) => {
            return team_get(
                &args.output,
                "/v1/team/documents/known",
                team_id.as_deref(),
                &[],
            )
        }
        TeamAction::Documents(TeamDocumentsAction::Fetch { paths, team_id }) => {
            return team_paths_post(&args.output, "/v1/team/documents/fetch", team_id, paths)
        }
        TeamAction::Documents(TeamDocumentsAction::Release { paths, team_id }) => {
            return team_paths_post(&args.output, "/v1/team/documents/release", team_id, paths)
        }
        TeamAction::Conflicts(TeamConflictsAction::Ls { team_id }) => {
            return team_get(&args.output, "/v1/team/conflicts", team_id.as_deref(), &[])
        }
        TeamAction::Conflicts(TeamConflictsAction::Resolve {
            path,
            choice,
            sidecar,
            team_id,
        }) => return resolve_conflict(&args.output, path, choice, sidecar, team_id),
        TeamAction::Versions {
            path,
            cursor,
            team_id,
        } => {
            let mut extra = vec![("path", path)];
            if let Some(cursor) = cursor {
                extra.push(("cursor", cursor));
            }
            return team_get_owned(&args.output, "/v1/team/versions", team_id.as_deref(), extra);
        }
        TeamAction::File(TeamFileAction::Get {
            path,
            reference,
            team_id,
        }) => {
            return team_get_owned(
                &args.output,
                "/v1/team/file",
                team_id.as_deref(),
                vec![("path", path), ("ref", reference)],
            )
        }
        TeamAction::Changed { team_id } => {
            return team_get(&args.output, "/v1/team/changed", team_id.as_deref(), &[])
        }
        TeamAction::Secrets(TeamSecretsAction::Set {
            team_id,
            team_secret_file,
            team_secret,
        }) => set(team_id, team_secret_file, team_secret),
        TeamAction::Secrets(TeamSecretsAction::Show { team_id }) => show(team_id),
        TeamAction::Secrets(TeamSecretsAction::Rm { team_id, yes }) => clear(team_id, yes),
    };
    Ok(emit(&args.output, envelope))
}

fn team_query(team_id: Option<&str>, extra: &[(&str, String)]) -> Result<String, Value> {
    let team_id = match super::envelope::resolve_team_id(team_id) {
        Ok(id) => id,
        Err(u) => {
            let mut envelope = u.envelope();
            envelope["error"]["exit"] = json!(3);
            return Err(envelope);
        }
    };
    let mut qs = format!("teamId={}", super::envelope::urlencode(&team_id));
    for (key, value) in extra {
        qs.push_str(&format!("&{}={}", key, super::envelope::urlencode(value)));
    }
    Ok(qs)
}

fn team_get(
    output: &str,
    path: &str,
    team_id: Option<&str>,
    extra: &[(&str, &str)],
) -> anyhow::Result<i32> {
    let extra: Vec<(&str, String)> = extra.iter().map(|(k, v)| (*k, (*v).to_string())).collect();
    team_get_owned(output, path, team_id, extra)
}

fn team_get_owned(
    output: &str,
    path: &str,
    team_id: Option<&str>,
    extra: Vec<(&str, String)>,
) -> anyhow::Result<i32> {
    match team_query(team_id, &extra) {
        Ok(qs) => {
            let envelope = super::envelope::call_http(
                "team-cli",
                reqwest::Method::GET,
                &format!("{path}?{qs}"),
                None,
                None,
            )?;
            Ok(emit(output, super::envelope::wrap_ok_list(envelope)))
        }
        Err(envelope) => Ok(emit(output, envelope)),
    }
}

fn team_paths_post(
    output: &str,
    path: &str,
    team_id: Option<String>,
    paths: Vec<String>,
) -> anyhow::Result<i32> {
    let team_id = match super::envelope::resolve_team_id(team_id.as_deref()) {
        Ok(id) => id,
        Err(u) => {
            let mut envelope = u.envelope();
            envelope["error"]["exit"] = json!(3);
            return Ok(emit(output, envelope));
        }
    };
    super::envelope::run_http(
        output,
        "team-cli",
        reqwest::Method::POST,
        path,
        Some(json!({ "teamId": team_id, "paths": paths })),
        None,
    )
}

fn resolve_conflict(
    output: &str,
    path: String,
    choice: String,
    sidecar: Option<String>,
    team_id: Option<String>,
) -> anyhow::Result<i32> {
    let choice = match choice.trim() {
        "keep-local" | "keepLocal" => "keepLocal",
        "keep-remote" | "keepRemote" => "keepRemote",
        other => {
            return Ok(emit(
                output,
                usage(
                    "invalid_choice",
                    format!("--choice must be keep-local or keep-remote (got {other:?})"),
                    Some("amuxd team conflicts resolve --help"),
                )
                .envelope(),
            ))
        }
    };
    let team_id = match super::envelope::resolve_team_id(team_id.as_deref()) {
        Ok(id) => id,
        Err(u) => {
            let mut envelope = u.envelope();
            envelope["error"]["exit"] = json!(3);
            return Ok(emit(output, envelope));
        }
    };
    let mut body = json!({ "teamId": team_id, "path": path, "choice": choice });
    if let Some(sidecar) = sidecar.filter(|s| !s.trim().is_empty()) {
        body["sidecar"] = json!(sidecar);
    }
    super::envelope::run_http(
        output,
        "team-cli",
        reqwest::Method::POST,
        "/v1/team/conflicts/resolve",
        Some(body),
        None,
    )
}

fn resolve_team_id(explicit: Option<String>) -> anyhow::Result<String> {
    if let Some(id) = explicit {
        let id = id.trim().to_string();
        if id.is_empty() {
            anyhow::bail!("--team-id is empty");
        }
        return Ok(id);
    }
    let path = DaemonConfig::default_path();
    let config = DaemonConfig::load(&path).map_err(|e| {
        anyhow::anyhow!(
            "read {}: {e}. Run `amuxd init <teamclu://invite?token=...>` first, or pass --team-id.",
            path.display()
        )
    })?;
    config
        .team_id
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| {
            anyhow::anyhow!(
                "no team_id in {}. Run `amuxd init <teamclu://invite?token=...>` first, or pass --team-id.",
                path.display()
            )
        })
}

fn no_team(e: anyhow::Error) -> Value {
    error_envelope(
        "no_team",
        &e.to_string(),
        Some("amuxd init <invite-url>"),
        3,
        false,
    )
}

fn store_error(e: impl std::fmt::Display) -> Value {
    error_envelope("secret_store", &e.to_string(), None, 7, false)
}

/// What is set, masked.
fn state(store: &SecretStore, team_id: &str) -> Value {
    match store.load(team_id) {
        Ok(s) => success(json!({
            "teamId": team_id,
            "teamSecret": mask(s.oss_team_secret.as_deref()),
        })),
        Err(e) => store_error(e),
    }
}

fn read_secret_file(path: &str) -> Result<String, Value> {
    let text = if path == "-" {
        let mut s = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut s)
            .map_err(|e| usage("unreadable_file", format!("read stdin: {e}"), None).envelope())?;
        s
    } else {
        std::fs::read_to_string(path)
            .map_err(|e| usage("unreadable_file", format!("read {path}: {e}"), None).envelope())?
    };
    Ok(text.trim().to_string())
}

fn set(
    team_id: Option<String>,
    team_secret_file: Option<String>,
    team_secret: Option<String>,
) -> Value {
    let team_id = match resolve_team_id(team_id) {
        Ok(id) => id,
        Err(e) => return no_team(e),
    };
    let secret = match (team_secret_file, team_secret) {
        (Some(path), _) => match read_secret_file(&path) {
            Ok(s) => s,
            Err(envelope) => return envelope,
        },
        (None, Some(s)) => s.trim().to_string(),
        (None, None) => {
            return usage(
                "missing_secret",
                "nothing to set: pass --team-secret-file <path> (or - for stdin)",
                Some("printf %s \"$SECRET\" | amuxd team secrets set --team-secret-file -"),
            )
            .envelope()
        }
    };
    if let Err(e) = validate_team_secret(&secret) {
        return usage("invalid_secret", format!("team secret: {e}"), None).envelope();
    }
    let incoming = TeamSecrets {
        oss_team_secret: Some(secret),
        user_jwt: None,
        channel_secrets: Default::default(),
    };
    let store = SecretStore::new();
    if let Err(e) = store.merge(&team_id, &incoming) {
        return store_error(e);
    }
    let mut envelope = state(&store, &team_id);
    if envelope["ok"] == true {
        envelope["data"]["next"] =
            json!("restart the daemon (`amuxd stop && amuxd start`) so sync picks it up");
    }
    envelope
}

fn show(team_id: Option<String>) -> Value {
    match resolve_team_id(team_id) {
        Ok(id) => state(&SecretStore::new(), &id),
        Err(e) => no_team(e),
    }
}

use crate::sync::secret_store::mask_secret as mask;

fn clear(team_id: Option<String>, yes: bool) -> Value {
    let team_id = match resolve_team_id(team_id) {
        Ok(id) => id,
        Err(e) => return no_team(e),
    };
    if !yes {
        return usage(
            "confirm_required",
            format!("this removes every stored secret for team {team_id} and cannot be undone"),
            Some("amuxd team secrets rm --yes"),
        )
        .envelope();
    }
    match SecretStore::new().clear(&team_id) {
        Ok(()) => success(json!({ "teamId": team_id, "removed": true })),
        Err(e) => store_error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn team_secret_must_be_64_hex() {
        assert!(validate_team_secret(&"ab".repeat(32)).is_ok());
        assert!(validate_team_secret(&"AB".repeat(32)).is_ok());
        // Too short, and the length is what a user is most likely to get wrong.
        assert!(validate_team_secret("abcd").is_err());
        // Right length, but 'z' is not hex — would fail at HKDF decode.
        assert!(validate_team_secret(&"z".repeat(64)).is_err());
    }

    #[test]
    fn mask_reveals_only_the_edges() {
        assert_eq!(mask(None), "(unset)");
        // A short value has no safe middle to elide.
        assert_eq!(mask(Some("short")), "(set)");
        assert_eq!(mask(Some("0123456789abcdef")), "(set, 0123…cdef)");
    }

    #[test]
    fn explicit_team_id_wins_and_rejects_blank() {
        assert_eq!(resolve_team_id(Some("t-1".into())).unwrap(), "t-1");
        assert!(resolve_team_id(Some("   ".into())).is_err());
    }

    #[test]
    fn team_sync_status_and_documents_parse() {
        match crate::cli::Cli::try_parse_from(["amuxd", "team", "sync"])
            .unwrap()
            .command
        {
            crate::cli::Commands::Team(args) => {
                assert!(matches!(args.action, TeamAction::Sync { action: None }));
            }
            _ => unreachable!(),
        }
        match crate::cli::Cli::try_parse_from(["amuxd", "team", "sync", "status"])
            .unwrap()
            .command
        {
            crate::cli::Commands::Team(args) => match args.action {
                TeamAction::Sync {
                    action: Some(TeamSyncAction::Status { .. }),
                } => {}
                other => panic!("{other:?}"),
            },
            _ => unreachable!(),
        }
        match crate::cli::Cli::try_parse_from([
            "amuxd",
            "team",
            "documents",
            "fetch",
            "--path",
            "documents/a.md",
        ])
        .unwrap()
        .command
        {
            crate::cli::Commands::Team(args) => match args.action {
                TeamAction::Documents(TeamDocumentsAction::Fetch { paths, .. }) => {
                    assert_eq!(paths, vec!["documents/a.md"]);
                }
                other => panic!("{other:?}"),
            },
            _ => unreachable!(),
        }
        match crate::cli::Cli::try_parse_from([
            "amuxd",
            "team",
            "conflicts",
            "resolve",
            "--path",
            "knowledge/a.md",
            "--choice",
            "keep-local",
        ])
        .unwrap()
        .command
        {
            crate::cli::Commands::Team(args) => match args.action {
                TeamAction::Conflicts(TeamConflictsAction::Resolve { choice, .. }) => {
                    assert_eq!(choice, "keep-local");
                }
                other => panic!("{other:?}"),
            },
            _ => unreachable!(),
        }
    }
}

/// `amuxd team sync`: push local changes to the team's shared folder and pull
/// remote ones now, through the running daemon (`POST /v1/team/sync`, forced).
/// It replaced the `teamclu-introspect` `sync_team_dir` MCP tool, so it keeps
/// the agent output contract (`amuxd app`'s), unlike `team secrets`.
///
/// No workspace is named: sync is per team, and naming one only asks the
/// daemon to repair that folder's team links — from an agent's arbitrary
/// current directory that would plant links where nobody wants them.
fn sync(output: &str) -> anyhow::Result<i32> {
    super::envelope::run_http(
        output,
        "team-sync-cli",
        reqwest::Method::POST,
        "/v1/team/sync",
        Some(serde_json::json!({ "forceSync": true, "allowBulkAdd": false })),
        None,
    )
}
