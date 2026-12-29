//! An app's main session and the actions visitors send it
//! (docs/specs/2026-11-29-app-agent-session-design.md §4.1, §4.4).
//!
//! `amuxd app agent show|enable|disable` and `amuxd app action
//! ls|show|ack`. The agent that answers in the main session is this daemon's
//! own agent; `ack` is how it writes its answer back to the page.

use serde_json::{json, Value};

use crate::checkout::workspace_paths_match;
use crate::error::ErrorKind;
use crate::row::{app_path, items_of, row_id, row_str};
use crate::{AppOps, OpError};

/// What `ack --status` takes.
pub const ACK_STATUSES: [&str; 3] = ["delivered", "done", "failed"];
/// What `action ls --status` takes.
pub const ACTION_STATUSES: [&str; 5] = ["queued", "delivered", "done", "failed", "expired"];

fn action_out(a: &Value) -> Value {
    json!({
        "id": a.get("id"),
        "name": a.get("name"),
        "status": a.get("status"),
        "user_id": a.get("userId"),
        "user_email": a.get("userEmail"),
        "data": a.get("data"),
        "page": a.get("page"),
        "page_revision": a.get("pageRevision"),
        "deploy_revision": a.get("deployRevision"),
        "gesture_age_ms": a.get("gestureAgeMs"),
        "reply": a.get("reply"),
        "result": a.get("result"),
        "message_id": a.get("messageId"),
        "created_at": a.get("createdAt"),
        "finished_at": a.get("finishedAt"),
    })
}

fn main_session_out(m: &Value) -> Value {
    json!({
        "session_id": m.get("sessionId"),
        "agent_actor_id": m.get("agentActorId"),
        "enabled": m.get("enabled"),
        "daily_action_cap": m.get("dailyActionCap"),
        "server_actions_enabled": m.get("serverActionsEnabled"),
        "worktree_path": m.get("worktreePath"),
    })
}

impl AppOps<'_> {
    /// `agent show` — the app's main session, or that it has none.
    pub async fn agent_show(&self, row: &Value) -> Result<Value, OpError> {
        let app_id = row_id(row)?;
        match self
            .get(
                &app_path(&app_id, "/agent"),
                "Reading the app's main session",
            )
            .await
        {
            Ok(m) => Ok(json!({
                "action": "agent_show",
                "app_id": app_id,
                "main_session": main_session_out(&m),
            })),
            Err(e) if e.kind == ErrorKind::NotFound => Ok(json!({
                "action": "agent_show",
                "app_id": app_id,
                "main_session": null,
                "next": "amuxd app agent enable --session <id>",
            })),
            Err(e) => Err(e),
        }
    }

    /// Existing runtime sessions cannot be queried as work sessions. For
    /// every other candidate, reject a work binding before touching Git.
    /// The scoped PUT repeats the exclusion under the session row lock.
    pub async fn check_runtime_candidate(
        &self,
        scoped: &AppOps<'_>,
        app: uuid::Uuid,
        session: uuid::Uuid,
    ) -> Result<(), OpError> {
        match scoped
            .get(
                &app_path(&app.to_string(), "/agent"),
                "Checking the current runtime session",
            )
            .await
        {
            Ok(existing) if existing["sessionId"] == session.to_string() => return Ok(()),
            Err(err) if err.kind != ErrorKind::NotFound => return Err(err),
            _ => {}
        }
        if self.work_binding(app, session).await?.is_some() {
            return Err(OpError::conflict(
                "work_session",
                "A work session cannot become a runtime session",
            ));
        }
        Ok(())
    }

    /// `agent enable` — make `session_id` the app's main session, answered by
    /// this daemon's agent. `worktree` is the main session's own worktree on
    /// this machine, when there is one.
    pub async fn agent_enable(
        &self,
        row: &Value,
        session_id: &str,
        worktree: Option<&str>,
    ) -> Result<Value, OpError> {
        let app_id = row_id(row)?;
        let agent = self.daemon.actor_id().await.ok_or_else(|| {
            OpError::upstream(
                "no_agent_actor",
                "this daemon has no agent in the team yet, so nothing could answer the app's actions",
            )
            .with_next("amuxd status")
        })?;
        // The scoped PUT checks the runtime/work-session exclusion under
        // lock. Never move a development participant before it succeeds.
        let scoped = row["appEnvironmentId"].is_string();
        let mut seat = None;
        if let (false, Some(dir)) = (scoped, worktree) {
            seat = Some(self.seat_on_worktree(row, session_id, &agent, dir).await?);
        }
        let m = self
            .put(
                &app_path(&app_id, "/agent"),
                &json!({ "sessionId": session_id, "agentActorId": agent, "worktreePath": worktree }),
                "Turning on the app's main session",
            )
            .await?;
        if let (true, Some(dir)) = (scoped, worktree) {
            seat=Some(self.seat_on_worktree(row, session_id, &agent, dir).await.map_err(|_|OpError::upstream("runtime_seat_incomplete","Main session enabled. Retry enable with the same session to finish seating the daemon."))?);
        }
        Ok(json!({
            "action": "agent_enable",
            "app_id": app_id,
            "main_session": main_session_out(&m),
            "seat_workspace_id": seat,
            "notes": [
                "pages call teamclu.action(name, data) from <script src=\"/__teamclu/sdk.js\">; each action arrives in the main session",
                "answer an action with `amuxd app action ack <id> --say \"…\"`",
            ],
        }))
    }

    /// Seat this daemon's agent in `session_id` on the main session's own
    /// worktree: the workspace row for that folder (registered if this
    /// machine has none), then the participant's workspace moved to it. A
    /// turn there runs in a pi host of its own, which is how deploying from
    /// the main session is refused (spec §4.7).
    async fn seat_on_worktree(
        &self,
        row: &Value,
        session_id: &str,
        agent: &str,
        worktree: &str,
    ) -> Result<String, OpError> {
        let team_id = row_str(row, "teamId")
            .ok_or_else(|| OpError::upstream("no_team", "the app row names no team"))?;
        let app_name = row_str(row, "name").unwrap_or("app");
        let listing = self
            .get(
                &format!(
                    "/v1/workspaces?teamId={}&limit=200&agentId={}",
                    urlencoding::encode(team_id),
                    urlencoding::encode(agent)
                ),
                "Listing this machine's workspaces",
            )
            .await?;
        let existing = items_of(&listing).into_iter().find(|w| {
            w.get("archived").and_then(Value::as_bool) != Some(true)
                && row_str(w, "path").is_some_and(|p| workspace_paths_match(p, worktree))
        });
        let workspace_id = match existing.as_ref().and_then(|w| row_str(w, "id")) {
            Some(id) => id.to_string(),
            None => {
                let created = self
                    .post(
                        "/v1/workspaces",
                        &json!({
                            "teamId": team_id,
                            "agentId": agent,
                            "createdByMemberId": null,
                            "name": format!("{app_name} · 主会话"),
                            "path": worktree,
                            "archived": false,
                        }),
                        "Registering the main session's worktree",
                    )
                    .await?;
                row_str(&created, "id").map(str::to_string).ok_or_else(|| {
                    OpError::upstream("no_workspace_id", "the workspace write returned no id")
                })?
            }
        };
        self.put(
            &format!(
                "/v1/sessions/{}/participants/{}/workspace",
                urlencoding::encode(session_id),
                urlencoding::encode(agent)
            ),
            &json!({ "workspaceId": workspace_id }),
            "Seating the agent on the main session's worktree",
        )
        .await?;
        Ok(workspace_id)
    }

    /// `agent disable` — stop taking actions. The session stays.
    pub async fn agent_disable(&self, row: &Value) -> Result<Value, OpError> {
        let app_id = row_id(row)?;
        let m = self
            .del(
                &app_path(&app_id, "/agent"),
                "Turning off the app's main session",
            )
            .await?;
        Ok(json!({
            "action": "agent_disable",
            "app_id": app_id,
            "main_session": main_session_out(&m),
        }))
    }

    /// `agent server-actions enable|disable` — whether the app's backend may post
    /// actions (spec 2026-11-29 §11.4). Needs admin; takes effect at once.
    pub async fn agent_server_actions(&self, row: &Value, enabled: bool) -> Result<Value, OpError> {
        let app_id = row_id(row)?;
        let m = self
            .put(
                &app_path(&app_id, "/agent/server-actions"),
                &json!({ "enabled": enabled }),
                "Changing the app's server actions",
            )
            .await?;
        Ok(json!({
            "action": "agent_server_actions",
            "app_id": app_id,
            "main_session": main_session_out(&m),
        }))
    }

    /// `action ls` — the app's actions, newest first.
    pub async fn action_ls(
        &self,
        row: &Value,
        status: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Value, OpError> {
        let app_id = row_id(row)?;
        if let Some(s) = status {
            if !ACTION_STATUSES.contains(&s) {
                return Err(OpError::invalid(
                    "invalid_status",
                    format!("--status must be one of: {}", ACTION_STATUSES.join(", ")),
                ));
            }
        }
        let mut query = Vec::new();
        if let Some(s) = status {
            query.push(format!("status={s}"));
        }
        if let Some(n) = limit {
            query.push(format!("limit={}", n.clamp(1, 100)));
        }
        let path = if query.is_empty() {
            app_path(&app_id, "/actions")
        } else {
            app_path(&app_id, &format!("/actions?{}", query.join("&")))
        };
        let page = self.get(&path, "Listing the app's actions").await?;
        let actions: Vec<Value> = items_of(&page).iter().map(action_out).collect();
        Ok(json!({ "action": "action_ls", "app_id": app_id, "actions": actions }))
    }

    /// `action show` — one action in full.
    pub async fn action_show(&self, row: &Value, action_id: &str) -> Result<Value, OpError> {
        let app_id = row_id(row)?;
        let a = self
            .get(
                &app_path(
                    &app_id,
                    &format!("/actions/{}", urlencoding::encode(action_id)),
                ),
                "Reading the action",
            )
            .await?;
        Ok(json!({ "action": "action_show", "app_id": app_id, "app_action": action_out(&a) }))
    }

    /// `action ack` — answer an action. `delivered` with a reply is a
    /// progress line; `done` and `failed` finish it.
    pub async fn action_ack(
        &self,
        row: &Value,
        action_id: &str,
        status: &str,
        reply: Option<&str>,
        result: Option<&Value>,
    ) -> Result<Value, OpError> {
        let app_id = row_id(row)?;
        if !ACK_STATUSES.contains(&status) {
            return Err(OpError::invalid(
                "invalid_status",
                format!("the status must be one of: {}", ACK_STATUSES.join(", ")),
            ));
        }
        let mut body = json!({ "status": status, "reply": reply });
        if let Some(r) = result {
            body["result"] = r.clone();
        }
        let a = self
            .post(
                &app_path(
                    &app_id,
                    &format!("/actions/{}/ack", urlencoding::encode(action_id)),
                ),
                &body,
                "Answering the action",
            )
            .await?;
        Ok(json!({ "action": "action_ack", "app_id": app_id, "app_action": action_out(&a) }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{FakeCloud, FakeDaemon, TestHost};
    use crate::Method;

    fn row() -> Value {
        json!({ "id": "a1", "name": "账本", "teamId": "t1" })
    }

    #[tokio::test]
    async fn show_says_when_an_app_has_no_main_session() {
        let cloud = FakeCloud::default();
        let (daemon, host) = (FakeDaemon::default(), TestHost);
        let ops = AppOps::new(&cloud, &daemon, &host);
        let out = ops.agent_show(&row()).await.unwrap();
        assert!(out["main_session"].is_null());
        assert_eq!(out["next"], "amuxd app agent enable --session <id>");
    }

    #[tokio::test]
    async fn environment_work_candidate_refused_before_any_mutation() {
        let cloud = FakeCloud::default();
        let (daemon, host) = (FakeDaemon::default(), TestHost);
        let ops = AppOps::new(&cloud, &daemon, &host);
        let app = uuid::Uuid::from_u128(1);
        let session = uuid::Uuid::from_u128(2);
        cloud.reply(Method::Get,&format!("/v1/apps/{app}/sessions/{session}/work-binding"),
            json!({"appId":app,"sessionId":session,"appEnvironmentId":uuid::Uuid::from_u128(3),"branch":"test","bindingRevision":"9","repositoryId":"github:42"}));
        assert_eq!(
            ops.check_runtime_candidate(&ops, app, session)
                .await
                .unwrap_err()
                .code,
            "work_session"
        );
        assert!(cloud
            .calls
            .lock()
            .unwrap()
            .iter()
            .all(|(m, _, _)| *m == Method::Get));
    }

    #[tokio::test]
    async fn environment_rejected_main_session_never_moves_the_work_seat() {
        let cloud = FakeCloud::default();
        cloud.fail(
            Method::Put,
            "/v1/apps/a1/agent",
            409,
            r#"{"code":"work_session"}"#,
        );
        let (daemon, host) = (FakeDaemon::default(), TestHost);
        let ops = AppOps::new(&cloud, &daemon, &host);
        let mut scoped = row();
        scoped["appEnvironmentId"] = json!("e");
        assert_eq!(
            ops.agent_enable(&scoped, "s1", Some("/w/main"))
                .await
                .unwrap_err()
                .code,
            "work_session"
        );
        assert_eq!(cloud.calls.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn enable_names_this_daemons_agent() {
        let cloud = FakeCloud::default();
        cloud.reply(
            Method::Get,
            "/v1/workspaces?teamId=t1&limit=200&agentId=agent-1",
            json!({ "items": [] }),
        );
        cloud.reply(Method::Post, "/v1/workspaces", json!({ "id": "ws-main" }));
        cloud.reply(
            Method::Put,
            "/v1/sessions/s1/participants/agent-1/workspace",
            json!(null),
        );
        cloud.reply(
            Method::Put,
            "/v1/apps/a1/agent",
            json!({ "sessionId": "s1", "agentActorId": "agent-1", "enabled": true }),
        );
        let (daemon, host) = (FakeDaemon::default(), TestHost);
        let ops = AppOps::new(&cloud, &daemon, &host);
        let out = ops
            .agent_enable(&row(), "s1", Some("/w/main"))
            .await
            .unwrap();
        assert_eq!(out["main_session"]["enabled"], true);
        assert_eq!(out["seat_workspace_id"], "ws-main");
        assert_eq!(
            cloud.calls_to(
                Method::Put,
                "/v1/sessions/s1/participants/agent-1/workspace"
            ),
            vec![Some(json!({ "workspaceId": "ws-main" }))]
        );
        let created = cloud.calls_to(Method::Post, "/v1/workspaces");
        assert_eq!(created[0].as_ref().unwrap()["path"], "/w/main");
        assert_eq!(
            cloud.calls_to(Method::Put, "/v1/apps/a1/agent"),
            vec![Some(
                json!({ "sessionId": "s1", "agentActorId": "agent-1", "worktreePath": "/w/main" })
            )]
        );
    }

    #[tokio::test]
    async fn server_actions_put_the_switch_and_read_it_back() {
        let cloud = FakeCloud::default();
        cloud.reply(
            Method::Put,
            "/v1/apps/a1/agent/server-actions",
            json!({ "sessionId": "s1", "enabled": true, "serverActionsEnabled": true }),
        );
        let (daemon, host) = (FakeDaemon::default(), TestHost);
        let ops = AppOps::new(&cloud, &daemon, &host);
        let out = ops.agent_server_actions(&row(), true).await.unwrap();
        assert_eq!(out["action"], "agent_server_actions");
        assert_eq!(out["main_session"]["server_actions_enabled"], true);
    }

    #[tokio::test]
    async fn ack_checks_the_status_before_asking() {
        let cloud = FakeCloud::default();
        let (daemon, host) = (FakeDaemon::default(), TestHost);
        let ops = AppOps::new(&cloud, &daemon, &host);
        let err = ops
            .action_ack(&row(), "x", "finished", None, None)
            .await
            .unwrap_err();
        assert_eq!(err.code, "invalid_status");
        assert!(cloud.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn ack_sends_the_reply_and_result() {
        let cloud = FakeCloud::default();
        cloud.reply(
            Method::Post,
            "/v1/apps/a1/actions/x/ack",
            json!({ "id": "x", "status": "done", "reply": "好了" }),
        );
        let (daemon, host) = (FakeDaemon::default(), TestHost);
        let ops = AppOps::new(&cloud, &daemon, &host);
        let out = ops
            .action_ack(&row(), "x", "done", Some("好了"), Some(&json!({ "n": 1 })))
            .await
            .unwrap();
        assert_eq!(out["app_action"]["status"], "done");
        assert_eq!(
            cloud.calls_to(Method::Post, "/v1/apps/a1/actions/x/ack"),
            vec![Some(
                json!({ "status": "done", "reply": "好了", "result": { "n": 1 } })
            )]
        );
    }

    #[tokio::test]
    async fn ls_passes_the_filter_and_refuses_an_unknown_one() {
        let cloud = FakeCloud::default();
        cloud.reply(
            Method::Get,
            "/v1/apps/a1/actions?status=queued&limit=5",
            json!({ "items": [{ "id": "x", "status": "queued" }] }),
        );
        let (daemon, host) = (FakeDaemon::default(), TestHost);
        let ops = AppOps::new(&cloud, &daemon, &host);
        let out = ops
            .action_ls(&row(), Some("queued"), Some(5))
            .await
            .unwrap();
        assert_eq!(out["actions"][0]["id"], "x");
        assert_eq!(
            ops.action_ls(&row(), Some("waiting"), None)
                .await
                .unwrap_err()
                .code,
            "invalid_status"
        );
    }
}
