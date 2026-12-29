//! Application identity and selection. No implicit default, even with one visible item.
use crate::{app_path, row_str, AppOps, Cloud, CloudError, Method, OpError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentTarget {
    pub app_id: Uuid,
    pub app_environment_id: Uuid,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkBinding {
    #[serde(flatten)]
    pub target: EnvironmentTarget,
    pub session_id: Uuid,
    pub repository_id: String,
    pub branch: String,
    pub binding_revision: String,
}

pub fn environment_action(action: &str) -> bool {
    matches!(
        action,
        "status" | "deploy" | "undeploy" | "logs" | "fc" | "update" | "runtime"
    ) || [
        "env_", "cron_", "files_", "domain_", "data_", "gate_", "agent_", "action_",
    ]
    .iter()
    .any(|prefix| action.starts_with(prefix))
}

pub fn upgrade_required() -> OpError {
    OpError::upstream(
        "app_environment_upgrade_required",
        "Upgrade Cloud API for application environment support",
    )
}

impl AppOps<'_> {
    pub async fn environments(&self, app_id: Uuid) -> Result<Value, OpError> {
        let listing = self
            .get(
                &app_path(&app_id.to_string(), "/environments"),
                "Listing environments",
            )
            .await?;
        if listing["appId"] != app_id.to_string() || !listing["items"].is_array() {
            return Err(upgrade_required());
        }
        Ok(listing)
    }

    pub async fn work_binding(
        &self,
        app_id: Uuid,
        session_id: Uuid,
    ) -> Result<Option<WorkBinding>, OpError> {
        let value = self
            .get(
                &app_path(
                    &app_id.to_string(),
                    &format!("/sessions/{session_id}/work-binding"),
                ),
                "Checking the current work session",
            )
            .await?;
        if value.is_null() {
            return Ok(None);
        }
        let binding: WorkBinding = serde_json::from_value(value).map_err(|_| upgrade_required())?;
        if binding.session_id != session_id
            || binding.target.app_id != app_id
            || binding.repository_id.is_empty()
            || binding.branch.is_empty()
            || binding.binding_revision.is_empty()
        {
            return Err(OpError::conflict(
                "app_work_binding_conflict",
                "Work session does not match this app",
            ));
        }
        Ok(Some(binding))
    }
}

impl EnvironmentTarget {
    pub fn select(
        app_id: Uuid,
        explicit: Option<Uuid>,
        binding: Option<&WorkBinding>,
    ) -> Result<Option<Self>, OpError> {
        if let Some(pin) = binding {
            if pin.target.app_id != app_id
                || explicit.is_some_and(|id| id != pin.target.app_environment_id)
            {
                return Err(OpError::invalid(
                    "app_work_binding_conflict",
                    "Explicit target conflicts with this work session",
                ));
            }
            return Ok(Some(pin.target.clone()));
        }
        Ok(explicit.map(|app_environment_id| Self {
            app_id,
            app_environment_id,
        }))
    }

    pub fn record(&self, listing: &Value, binding: Option<&WorkBinding>) -> Result<Value, OpError> {
        let rows = listing["items"].as_array().ok_or_else(upgrade_required)?;
        let mut matches = rows
            .iter()
            .filter(|item| item["appEnvironmentId"] == self.app_environment_id.to_string());
        let row = matches
            .next()
            .ok_or_else(|| OpError::not_found("not_found", "Environment unavailable"))?;
        if listing["appId"] != self.app_id.to_string()
            || matches.next().is_some()
            || row_str(row, "bindingRevision").is_none()
        {
            return Err(upgrade_required());
        }
        if binding.is_some_and(|pin| {
            pin.target != *self
                || row["branch"] != pin.branch
                || row["bindingRevision"] != pin.binding_revision
        }) {
            return Err(OpError::conflict(
                "app_work_binding_conflict",
                "The environment was rebound. Start a new work session",
            ));
        }
        Ok(row.clone())
    }
}

/// One adapter per operation, including retries, subresource discovery,
/// polling and failure reporting. Workspace / participant calls are not app routes.
pub struct EnvironmentCloud<'a> {
    pub inner: &'a dyn Cloud,
    pub target: Option<&'a EnvironmentTarget>,
}

impl EnvironmentCloud<'_> {
    fn path(&self, path: &str, body: Option<&Value>) -> Result<String, CloudError> {
        let Some(target) = self.target else {
            return Ok(path.to_string());
        };
        let Some(rest) = path.strip_prefix("/v1/apps/") else {
            return Ok(path.to_string());
        };
        let names = ["appEnvironmentId", "environmentId", "gatewayEnvironmentId"];
        if rest.split(['/', '?']).next() != Some(target.app_id.to_string().as_str())
            || names
                .iter()
                .any(|name| body.is_some_and(|v| v.get(name).is_some()))
            || path.split_once('?').is_some_and(|(_, query)| {
                query
                    .split('&')
                    .any(|kv| names.contains(&kv.split('=').next().unwrap_or_default()))
            })
        {
            return Err(CloudError {
                status: 400,
                code: "invalid_environment_selector".into(),
                message: "Conflicting application or selector".into(),
            });
        }
        let sep = if path.contains('?') { '&' } else { '?' };
        Ok(format!(
            "{path}{sep}appEnvironmentId={}",
            target.app_environment_id
        ))
    }
}
#[async_trait::async_trait]
impl Cloud for EnvironmentCloud<'_> {
    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Option<Duration>,
    ) -> Result<Value, CloudError> {
        let scoped = self.path(path, body)?;
        self.inner.send(method, &scoped, body, timeout).await
    }
    async fn post_keyed(&self, path: &str, body: &Value, key: &str) -> Result<Value, CloudError> {
        self.inner
            .post_keyed(&self.path(path, Some(body))?, body, key)
            .await
    }
    async fn pause(&self, duration: Duration) {
        self.inner.pause(duration).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{test_support::*, AppSelector};

    fn target() -> EnvironmentTarget {
        EnvironmentTarget {
            app_id: Uuid::from_u128(1),
            app_environment_id: Uuid::from_u128(2),
        }
    }

    #[tokio::test]
    async fn environment_trusted_binding_checks_session_app_revision_and_branch_before_writes() {
        let cloud = FakeCloud::default();
        let daemon = FakeDaemon::default();
        let ops = AppOps::new(&cloud, &daemon, &TestHost);
        let t = target();
        let session = Uuid::from_u128(3);
        let route = format!("/v1/apps/{}/sessions/{session}/work-binding", t.app_id);
        let mut binding = json!({"appId":t.app_id,"appEnvironmentId":t.app_environment_id,"sessionId":session,
            "branch":"test","bindingRevision":"9007199254740993","repositoryId":"github:3"});
        cloud.reply(Method::Get, &route, binding.clone());
        let pin = ops.work_binding(t.app_id, session).await.unwrap().unwrap();
        assert_eq!(
            EnvironmentTarget::select(t.app_id, None, Some(&pin)).unwrap(),
            Some(t.clone())
        );
        assert!(EnvironmentTarget::select(t.app_id, Some(session), Some(&pin)).is_err());
        assert!(EnvironmentTarget::select(session, None, Some(&pin)).is_err());
        let mut listing = json!({"appId":t.app_id,"items":[binding.clone()]});
        assert!(t.record(&listing, Some(&pin)).is_ok());
        listing["items"][0]["branch"] = json!("prod");
        assert!(t.record(&listing, Some(&pin)).is_err());
        listing["items"][0]["branch"] = json!("test");
        listing["items"][0]["bindingRevision"] = json!("9007199254740995");
        assert!(t.record(&listing, Some(&pin)).is_err());
        binding["sessionId"] = json!(t.app_id);
        cloud.reply(Method::Get, &route, binding);
        assert!(ops.work_binding(t.app_id, session).await.is_err());
        cloud.reply(Method::Get, &route, Value::Null);
        assert!(ops.work_binding(t.app_id, session).await.unwrap().is_none());
        assert!(EnvironmentTarget::select(t.app_id, None, None)
            .unwrap()
            .is_none());
        assert!(cloud
            .calls
            .lock()
            .unwrap()
            .iter()
            .all(|(m, _, _)| *m == Method::Get));
        assert!(
            daemon.builds.lock().unwrap().is_empty() && daemon.seeds.lock().unwrap().is_empty()
        );
    }

    #[tokio::test]
    async fn environment_routes_every_resource_and_undeploy_poll_exactly_once() {
        let cloud = FakeCloud::default();
        let daemon = FakeDaemon::default();
        let t = target();
        let scoped = EnvironmentCloud {
            inner: &cloud,
            target: Some(&t),
        };
        let ops = AppOps::new(&scoped, &daemon, &TestHost);
        let row = json!({"id":t.app_id,"fcStatus":"live"});
        let base = format!("/v1/apps/{}", t.app_id);
        let query = format!("appEnvironmentId={}", t.app_environment_id);
        cloud.reply(
            Method::Post,
            &format!("{base}/undeploy?{query}"),
            json!({"operation":{"status":"running"}}),
        );
        cloud.reply(
            Method::Get,
            &format!("{base}?{query}"),
            json!({"id":t.app_id,"undeployOperation":{"status":"succeeded"}}),
        );
        assert!(ops.undeploy(&row).await.unwrap()["complete"] == true);
        let _ = ops.env_list(&row).await;
        let _ = ops.cron_list(&row).await;
        let _ = ops.logs(&row, &Default::default()).await;
        let _ = ops.files_list(&row, &Default::default()).await;
        let _ = ops.agent_disable(&row).await;
        assert!(ops
            .post(&format!("{base}/undeploy?{query}"), &json!({}), "Duplicate")
            .await
            .is_err());
        assert!(ops
            .post(
                &format!("{base}/undeploy"),
                &json!({"appEnvironmentId":t.app_environment_id}),
                "Duplicate"
            )
            .await
            .is_err());
        assert!(ops
            .post("/v1/apps/other/undeploy", &json!({}), "Cross app")
            .await
            .is_err());
        let calls = cloud.calls.lock().unwrap();
        assert_eq!(calls.len(), 7);
        for (_, path, _) in calls.iter() {
            assert_eq!(path.matches("appEnvironmentId=").count(), 1);
            assert!(path.ends_with(&query));
        }
        assert!(
            calls
                .iter()
                .any(|(_, p, _)| p.contains("/logs?sinceMinutes=")
                    && p.contains("&appEnvironmentId="))
        );
        assert_eq!(
            scoped.path("/v1/workspaces", None).unwrap(),
            "/v1/workspaces"
        );
    }

    use serde_json::json;
    #[tokio::test]
    async fn environment_rejects_cross_team_before_writes() {
        let cloud = FakeCloud::default();
        cloud.reply(
            crate::Method::Get,
            "/v1/apps/a",
            json!({"id":"a","teamId":"other"}),
        );
        let daemon = FakeDaemon::default();
        let ops = AppOps::new(&cloud, &daemon, &TestHost);
        let err = ops
            .resolve_app(
                "team",
                &AppSelector {
                    app_id: Some("a".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, "not_found");
        assert_eq!(cloud.calls.lock().unwrap().len(), 1);
    }
}
