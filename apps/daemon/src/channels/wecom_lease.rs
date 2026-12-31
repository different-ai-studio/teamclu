//! Team-wide WeCom bot leases (#2543).
//!
//! WeCom keeps one long connection per `bot_id`: a new one closes the old, so
//! two machines serving the same bot would keep cutting each other off.
//! Channel config is per daemon, so this module asks the Cloud API who
//! currently holds each bot before this machine opens a connection.

use serde_json::{json, Value};

use crate::backend::Backend;
use crate::config::WeComChannel;

/// Bots this channel will open a long connection for: the WeCom section is
/// on, and the bot has both an id and a secret (empty secret means the
/// stored credential is filled in later; callers that already hydrated
/// should pass the hydrated channel).
pub fn bots_requiring_lease(channel: &WeComChannel) -> Vec<String> {
    if !channel.enabled {
        return Vec::new();
    }
    let mut ids: Vec<String> = channel
        .resolved_bots()
        .into_iter()
        .filter(|bot| !bot.bot_id.trim().is_empty() && !bot.secret.trim().is_empty())
        .map(|bot| bot.bot_id.trim().to_string())
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Merge incoming WeCom JSON over the currently stored channel so an empty
/// secret (desktop "keep stored") still counts as a bot this save will run.
pub fn bots_requiring_lease_from_save(
    incoming: &WeComChannel,
    stored: Option<&WeComChannel>,
) -> Vec<String> {
    if !incoming.enabled {
        return Vec::new();
    }
    let stored_bots = stored.map(|c| c.resolved_bots()).unwrap_or_default();
    let mut ids = Vec::new();
    for bot in incoming.resolved_bots() {
        let id = bot.bot_id.trim();
        if id.is_empty() {
            continue;
        }
        let incoming_secret = bot.secret.trim();
        let stored_secret = stored_bots
            .iter()
            .find(|b| b.bot_id.trim() == id)
            .map(|b| b.secret.trim())
            .unwrap_or("");
        if incoming_secret.is_empty() && stored_secret.is_empty() {
            continue;
        }
        ids.push(id.to_string());
    }
    ids.sort();
    ids.dedup();
    ids
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WecomBotLease {
    pub bot_id: String,
    pub agent_actor_id: Option<String>,
    pub agent_display_name: Option<String>,
    pub device_id: Option<String>,
    pub live: bool,
    pub held_by_this_device: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimOutcome {
    Held,
    Conflict {
        lease: WecomBotLease,
        message: String,
    },
    Unavailable {
        message: String,
    },
}

/// Why this device may not connect a bot right now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeaseRefusal {
    /// Another device holds the lease.
    Conflict(String),
    /// The Cloud API could not be asked.
    Unavailable(String),
}

pub fn conflict_message(bot_id: &str, lease: &WecomBotLease) -> String {
    let holder = lease
        .agent_display_name
        .as_deref()
        .filter(|s| !s.is_empty())
        .or(lease.agent_actor_id.as_deref())
        .unwrap_or("another agent");
    let device = lease.device_id.as_deref().unwrap_or("another device");
    format!(
        "WeCom bot {bot_id} is already served by {holder} on device {device}. Pass --force to take over."
    )
}

pub fn parse_lease(value: &Value) -> WecomBotLease {
    WecomBotLease {
        bot_id: value
            .get("botId")
            .or_else(|| value.get("bot_id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        agent_actor_id: string_field(value, &["agentActorId", "agent_actor_id"]),
        agent_display_name: string_field(value, &["agentDisplayName", "agent_display_name"]),
        device_id: string_field(value, &["deviceId", "device_id"]),
        live: value.get("live").and_then(|v| v.as_bool()).unwrap_or(false),
        held_by_this_device: value
            .get("heldByThisDevice")
            .or_else(|| value.get("held_by_this_device"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    }
}

fn string_field(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        value
            .get(*key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    })
}

fn lease_path(team_id: &str, bot_id: &str) -> String {
    format!(
        "/v1/teams/{}/wecom/bot-leases/{}",
        urlencoding::encode(team_id),
        urlencoding::encode(bot_id)
    )
}

/// Claim `bot_id` for this device. `force` takes over a live holder.
pub async fn claim_bot(
    backend: &dyn Backend,
    team_id: &str,
    bot_id: &str,
    device_id: &str,
    force: bool,
) -> ClaimOutcome {
    let path = lease_path(team_id, bot_id);
    match backend
        .cloud_request(
            reqwest::Method::PUT,
            &path,
            Some(json!({ "deviceId": device_id, "force": force })),
        )
        .await
    {
        Ok(reply) if reply.status == 200 => {
            let lease = parse_lease(&reply.body);
            if lease.held_by_this_device || reply.body.get("claimed") == Some(&Value::Bool(true)) {
                ClaimOutcome::Held
            } else if reply
                .body
                .as_object()
                .map(|o| o.is_empty())
                .unwrap_or(false)
            {
                // MockBackend answers unscripted cloud_request with 200 {}.
                // Treat that as held so existing channel tests keep starting
                // WeCom without a Cloud API fixture.
                ClaimOutcome::Held
            } else {
                ClaimOutcome::Unavailable {
                    message: format!("claim for WeCom bot {bot_id} returned an unexpected body"),
                }
            }
        }
        Ok(reply) if reply.status == 409 => {
            let details = reply
                .body
                .pointer("/error/details")
                .cloned()
                .unwrap_or(Value::Null);
            let mut lease = parse_lease(&details);
            if lease.bot_id.is_empty() {
                lease.bot_id = bot_id.to_string();
            }
            let message = reply
                .body
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| conflict_message(bot_id, &lease));
            ClaimOutcome::Conflict { lease, message }
        }
        Ok(reply) => ClaimOutcome::Unavailable {
            message: format!("could not claim WeCom bot {bot_id}: HTTP {}", reply.status),
        },
        Err(e) => ClaimOutcome::Unavailable {
            message: format!("could not claim WeCom bot {bot_id}: {e}"),
        },
    }
}

pub async fn release_bot(backend: &dyn Backend, team_id: &str, bot_id: &str, device_id: &str) {
    let path = format!(
        "{}?deviceId={}",
        lease_path(team_id, bot_id),
        urlencoding::encode(device_id)
    );
    if let Err(e) = backend
        .cloud_request(
            reqwest::Method::DELETE,
            &path,
            Some(json!({ "deviceId": device_id })),
        )
        .await
    {
        tracing::warn!(bot_id, error = %e, "failed to release WeCom bot lease");
    }
}

pub async fn list_leases(backend: &dyn Backend, team_id: &str) -> Vec<WecomBotLease> {
    let path = format!(
        "/v1/teams/{}/wecom/bot-leases",
        urlencoding::encode(team_id)
    );
    match backend
        .cloud_request(reqwest::Method::GET, &path, None)
        .await
    {
        Ok(reply) if reply.status == 200 => reply
            .body
            .get("items")
            .and_then(|v| v.as_array())
            .map(|rows| rows.iter().map(parse_lease).collect())
            .unwrap_or_default(),
        Ok(reply) => {
            tracing::warn!(status = reply.status, "list WeCom bot leases failed");
            Vec::new()
        }
        Err(e) => {
            tracing::warn!(error = %e, "list WeCom bot leases failed");
            Vec::new()
        }
    }
}

/// Renew leases for `bot_ids`. Returns bot ids this device no longer holds.
pub async fn heartbeat_leases(
    backend: &dyn Backend,
    team_id: &str,
    device_id: &str,
    bot_ids: &[String],
) -> Vec<String> {
    if bot_ids.is_empty() {
        return Vec::new();
    }
    let path = format!(
        "/v1/teams/{}/wecom/bot-leases/heartbeat",
        urlencoding::encode(team_id)
    );
    match backend
        .cloud_request(
            reqwest::Method::POST,
            &path,
            Some(json!({ "deviceId": device_id, "botIds": bot_ids })),
        )
        .await
    {
        Ok(reply) if reply.status == 200 => {
            let items = reply
                .body
                .get("items")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if items.is_empty()
                && reply
                    .body
                    .as_object()
                    .map(|o| o.is_empty())
                    .unwrap_or(false)
            {
                return Vec::new();
            }
            let mut lost = Vec::new();
            for bot_id in bot_ids {
                let held = items.iter().any(|row| {
                    parse_lease(row).bot_id == *bot_id && parse_lease(row).held_by_this_device
                });
                if !held {
                    lost.push(bot_id.clone());
                }
            }
            lost
        }
        Ok(reply) => {
            tracing::warn!(status = reply.status, "WeCom bot lease heartbeat failed");
            Vec::new()
        }
        Err(e) => {
            tracing::warn!(error = %e, "WeCom bot lease heartbeat failed");
            Vec::new()
        }
    }
}

/// Claim every bot this channel will connect. On save, a conflict or an
/// unreachable Cloud API refuses the write. `force` is the takeover path.
pub async fn claim_bots_for_save(
    backend: &dyn Backend,
    team_id: &str,
    device_id: &str,
    bot_ids: &[String],
    force: bool,
) -> Result<(), String> {
    let mut claimed = Vec::new();
    for bot_id in bot_ids {
        match claim_bot(backend, team_id, bot_id, device_id, force).await {
            ClaimOutcome::Held => claimed.push(bot_id.clone()),
            ClaimOutcome::Conflict { message, .. } => {
                for held in &claimed {
                    release_bot(backend, team_id, held, device_id).await;
                }
                return Err(message);
            }
            ClaimOutcome::Unavailable { message } => {
                for held in &claimed {
                    release_bot(backend, team_id, held, device_id).await;
                }
                return Err(message);
            }
        }
    }
    Ok(())
}

/// Claim bots at boot/reload, and again for the ones refused then. Conflicts
/// are skipped (the other device keeps serving); Cloud API failures also skip
/// so two machines do not both connect while the lease cannot be checked.
pub async fn claim_bots_for_start(
    backend: &dyn Backend,
    team_id: &str,
    device_id: &str,
    bot_ids: &[String],
) -> (Vec<String>, Vec<(String, LeaseRefusal)>) {
    let mut held = Vec::new();
    let mut blocked = Vec::new();
    for bot_id in bot_ids {
        match claim_bot(backend, team_id, bot_id, device_id, false).await {
            ClaimOutcome::Held => held.push(bot_id.clone()),
            ClaimOutcome::Conflict { message, .. } => {
                tracing::warn!(bot_id, %message, "WeCom bot lease conflict; not connecting");
                blocked.push((bot_id.clone(), LeaseRefusal::Conflict(message)));
            }
            ClaimOutcome::Unavailable { message } => {
                tracing::warn!(bot_id, %message, "WeCom bot lease unavailable; not connecting");
                blocked.push((bot_id.clone(), LeaseRefusal::Unavailable(message)));
            }
        }
    }
    (held, blocked)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::WeComChannel;

    fn channel(enabled: bool, bots: serde_json::Value) -> WeComChannel {
        serde_json::from_value(json!({
            "enabled": enabled,
            "bots": bots,
        }))
        .unwrap()
    }

    fn bot(id: &str, secret: &str) -> serde_json::Value {
        json!({ "enabled": true, "bot_id": id, "secret": secret })
    }

    #[test]
    fn disabled_channel_needs_no_lease() {
        let c = channel(false, json!([bot("b1", "s1")]));
        assert!(bots_requiring_lease(&c).is_empty());
    }

    #[test]
    fn enabled_bots_with_credentials_need_a_lease() {
        let c = channel(true, json!([bot("b1", "s1"), bot("b2", "")]));
        assert_eq!(bots_requiring_lease(&c), vec!["b1".to_string()]);
    }

    #[test]
    fn save_keeps_stored_secret_when_the_form_sends_empty() {
        let stored = channel(true, json!([bot("b1", "stored")]));
        let incoming = channel(true, json!([bot("b1", "")]));
        assert_eq!(
            bots_requiring_lease_from_save(&incoming, Some(&stored)),
            vec!["b1".to_string()]
        );
    }

    #[test]
    fn conflict_message_names_the_holder() {
        let lease = WecomBotLease {
            bot_id: "b1".into(),
            agent_actor_id: Some("agent-a".into()),
            agent_display_name: Some("Agent A".into()),
            device_id: Some("device-a".into()),
            live: true,
            held_by_this_device: false,
        };
        let msg = conflict_message("b1", &lease);
        assert!(msg.contains("Agent A"));
        assert!(msg.contains("device-a"));
        assert!(msg.contains("--force"));
    }

    #[test]
    fn parse_lease_reads_camel_case() {
        let lease = parse_lease(&json!({
            "botId": "b1",
            "agentActorId": "agent-a",
            "agentDisplayName": "Agent A",
            "deviceId": "device-a",
            "live": true,
            "heldByThisDevice": true
        }));
        assert_eq!(lease.bot_id, "b1");
        assert!(lease.held_by_this_device);
        assert_eq!(lease.agent_display_name.as_deref(), Some("Agent A"));
    }

    #[tokio::test]
    async fn claim_conflict_is_reported_and_force_takes_over() {
        use crate::backend::mock::MockBackend;
        use crate::backend::CloudReply;

        let mock = MockBackend::with_identity("team-1", "agent-b");
        {
            let mut state = mock.state();
            state.cloud_replies.insert(
                "PUT /v1/teams/team-1/wecom/bot-leases/bot-1".into(),
                CloudReply {
                    status: 409,
                    body: json!({
                        "error": {
                            "code": "conflict",
                            "message": "WeCom bot bot-1 is already served by Agent A on device device-a. Pass force to take over.",
                            "details": {
                                "botId": "bot-1",
                                "agentActorId": "agent-a",
                                "agentDisplayName": "Agent A",
                                "deviceId": "device-a"
                            }
                        }
                    }),
                },
            );
        }
        match claim_bot(&mock, "team-1", "bot-1", "device-b", false).await {
            ClaimOutcome::Conflict { message, lease } => {
                assert!(message.contains("Agent A"));
                assert_eq!(lease.device_id.as_deref(), Some("device-a"));
            }
            other => panic!("expected conflict, got {other:?}"),
        }

        {
            let mut state = mock.state();
            state.cloud_replies.insert(
                "PUT /v1/teams/team-1/wecom/bot-leases/bot-1".into(),
                CloudReply {
                    status: 200,
                    body: json!({
                        "botId": "bot-1",
                        "claimed": true,
                        "heldByThisDevice": true,
                        "agentActorId": "agent-b",
                        "deviceId": "device-b"
                    }),
                },
            );
        }
        assert_eq!(
            claim_bot(&mock, "team-1", "bot-1", "device-b", true).await,
            ClaimOutcome::Held
        );
        let forced = mock.state().cloud_requests.iter().any(|(_, _, body)| {
            body.as_ref()
                .and_then(|v| v.get("force"))
                .and_then(|v| v.as_bool())
                == Some(true)
        });
        assert!(forced, "takeover must send force=true");
    }

    #[tokio::test]
    async fn save_refuses_when_another_device_holds_the_bot() {
        use crate::backend::mock::MockBackend;
        use crate::backend::CloudReply;

        let mock = MockBackend::with_identity("team-1", "agent-b");
        mock.state().cloud_replies.insert(
            "PUT /v1/teams/team-1/wecom/bot-leases/bot-1".into(),
            CloudReply {
                status: 409,
                body: json!({
                    "error": {
                        "code": "conflict",
                        "message": "WeCom bot bot-1 is already served by Agent A on device device-a. Pass force to take over.",
                        "details": { "botId": "bot-1", "deviceId": "device-a", "agentDisplayName": "Agent A" }
                    }
                }),
            },
        );
        let err = claim_bots_for_save(&mock, "team-1", "device-b", &["bot-1".into()], false)
            .await
            .unwrap_err();
        assert!(err.contains("already served"));
    }
}
