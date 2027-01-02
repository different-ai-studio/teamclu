//! Local install of capability-pack CLIs.
//!
//! The catalog lives in the Cloud API. These routes only place a locked npm
//! package under the daemon's tool cache and report whether that binary is
//! installed, too old, logged out, or usable.

use axum::extract::Path;
use axum::Json;
use serde::{Deserialize, Serialize};

use super::auth::{require_scope, Principal};
use super::errors::HttpError;
use crate::tools_install::{
    self, BootstrapLoginOutcome, ConnectorSpec, ConnectorStatus, InstallOutcome, LoginMode,
    LoginView,
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorBody {
    pub connector_key: String,
    pub npm_package: String,
    pub locked_version: String,
    pub detect_bin: String,
    #[serde(default = "default_detect_args")]
    pub detect_args: Vec<String>,
    pub min_version: String,
    #[serde(default)]
    pub login_check_args: Vec<String>,
    #[serde(default)]
    pub login_args: Vec<String>,
    #[serde(default)]
    pub bootstrap_login_args: Vec<String>,
    #[serde(default)]
    pub runtime_env: std::collections::HashMap<String, String>,
    /// Omitted by clients older than `loginMode`; derived from the argv then.
    #[serde(default)]
    pub login_mode: Option<LoginMode>,
    #[serde(default)]
    pub registry_url: Option<String>,
}

fn default_detect_args() -> Vec<String> {
    vec!["--version".into()]
}

impl ConnectorBody {
    fn spec(self) -> ConnectorSpec {
        let login_mode = self
            .login_mode
            .unwrap_or_else(|| LoginMode::derive(&self.login_check_args, &self.login_args));
        ConnectorSpec {
            key: self.connector_key,
            npm_package: self.npm_package,
            locked_version: self.locked_version,
            detect_bin: self.detect_bin,
            detect_args: self.detect_args,
            min_version: self.min_version,
            login_check_args: self.login_check_args,
            login_args: self.login_args,
            bootstrap_login_args: self.bootstrap_login_args,
            runtime_env: self.runtime_env,
            login_mode,
            registry_url: self.registry_url.filter(|url| !url.is_empty()),
        }
    }
}

fn bad(err: String) -> HttpError {
    if err.contains("not installed") {
        HttpError::new(super::errors::ErrorCode::Conflict, err)
    } else if err.contains("must") || err.contains("not an exact") || err.contains("registryUrl") {
        HttpError::validation(err)
    } else {
        HttpError::internal(err)
    }
}

/// `POST /v1/tools/connectors/install`
pub async fn install_connector(
    principal: Principal,
    Json(body): Json<ConnectorBody>,
) -> Result<Json<InstallOutcome>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let spec = body.spec();
    tools_install::install_in(&tools_install::tools_root(), &spec)
        .await
        .map(Json)
        .map_err(bad)
}

/// `POST /v1/tools/connectors/status`
pub async fn connector_status(
    principal: Principal,
    Json(body): Json<ConnectorBody>,
) -> Result<Json<ConnectorStatus>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let spec = body.spec();
    tools_install::validate_spec(&spec).map_err(HttpError::validation)?;
    let status = tokio::task::spawn_blocking(move || {
        let login_env = if spec.login_check_args.is_empty() {
            Default::default()
        } else {
            tools_install::login_check_env()
        };
        tools_install::probe_in(&tools_install::tools_root(), &spec, &login_env)
    })
    .await
    .map_err(|e| HttpError::internal(e.to_string()))?;
    Ok(Json(status))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveBody {
    pub connector_key: String,
}

/// `POST /v1/tools/connectors/remove`
pub async fn remove_connector(
    principal: Principal,
    Json(body): Json<RemoveBody>,
) -> Result<Json<serde_json::Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    tools_install::remove_in(&tools_install::tools_root(), &body.connector_key).map_err(bad)?;
    Ok(Json(serde_json::json!({ "removed": true })))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginStart {
    id: String,
}

/// `POST /v1/tools/connectors/login`
pub async fn start_login(
    principal: Principal,
    Json(body): Json<ConnectorBody>,
) -> Result<Json<LoginStart>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let spec = body.spec();
    let id = tools_install::start_login_in(&tools_install::tools_root(), &spec).map_err(bad)?;
    Ok(Json(LoginStart { id }))
}

/// `GET /v1/tools/connectors/login/:id`
pub async fn login_status(
    principal: Principal,
    Path(id): Path<String>,
) -> Result<Json<LoginView>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    tools_install::login_view(&id)
        .map(Json)
        .ok_or_else(|| HttpError::not_found("login session not found"))
}

/// `POST /v1/tools/connectors/login/:id/cancel`
///
/// Kills the login process. A browser login binds a local callback port, so
/// a second attempt fails until the first one is gone.
pub async fn cancel_login(
    principal: Principal,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    if !tools_install::cancel_login(&id) {
        return Err(HttpError::not_found("login session not found"));
    }
    Ok(Json(serde_json::json!({ "cancelled": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapLoginBody {
    pub connector: ConnectorBody,
    pub grant: String,
    #[serde(default)]
    pub team_id: Option<String>,
}

/// `POST /v1/tools/connectors/bootstrap-login`
///
/// Non-interactive sign-in driven by an opaque one-time grant returned from
/// `POST /v1/auth/sso/handoff/redeem`. The grant is piped ONLY over stdin.
pub async fn bootstrap_login(
    principal: Principal,
    Json(body): Json<BootstrapLoginBody>,
) -> Result<Json<BootstrapLoginOutcome>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let spec = body.connector.spec();
    let extra_env = match body
        .team_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(tid) => crate::runtime::team_capability_packs::connector_isolation_env(
            tid,
            &spec.key,
            crate::runtime::team_capability_packs::should_isolate_connector_home(),
        ),
        None => Default::default(),
    };
    tools_install::bootstrap_login_in(&tools_install::tools_root(), &spec, &body.grant, &extra_env)
        .await
        .map(Json)
        .map_err(bad)
}
