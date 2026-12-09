//! HTTP integration tests for the workspace routes the daemon took over from
//! the desktop (ADR-0017): the device-wide `/v1/system-prompt` and
//! `POST /v1/workspaces/ensure-default`.
//!
//! Same harness as `http_default_workspace.rs`.

include!("support/crate_modules.rs");

use std::sync::Arc;
use std::time::Duration;

use crate::http::runtime_adapter::RuntimeManagerAdapter;
use backend::mock::MockBackend;
use backend::{AgentDefaults, Backend, WorkspaceRow};
use config::HttpConfig;
use reqwest::Client;
use serde_json::Value;
use tokio::sync::Mutex;

struct TestApp {
    _handle: crate::http::HttpHandle,
    client: Client,
    base: String,
    session_token: String,
}

/// Spawn the HTTP server with `backend` attached, then mint a session token
/// carrying exactly `scopes`.
async fn test_app(backend: Arc<dyn Backend>, scopes: &[&str]) -> (TestApp, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("tempdir");
    let token_path = dir.path().join("token");
    let cfg = HttpConfig {
        bind: "127.0.0.1:0".into(),
        token_file: Some(token_path.clone()),
        port_file: Some(dir.path().join("port")),
        heartbeat_interval: Duration::from_secs(5),
        ..HttpConfig::default()
    };
    let manager = Arc::new(Mutex::new(runtime::RuntimeManager::new(
        std::collections::HashMap::new(),
        None,
    )));
    let runtime = RuntimeManagerAdapter::new(manager, 256, None);
    let handle = crate::http::spawn(
        cfg,
        crate::http::server::metadata("actor".into(), "test"),
        runtime,
        None,
        None,
        test_sync_dispatcher(),
        None,
        Some(backend),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("spawn http server");
    let base = format!("http://{}", handle.local_addr);
    let root = std::fs::read_to_string(&token_path)
        .expect("read root token")
        .trim()
        .to_owned();
    let client = Client::new();

    let session_token = if scopes.is_empty() {
        String::new()
    } else {
        let resp: Value = client
            .post(format!("{base}/v1/auth/exchange"))
            .bearer_auth(&root)
            .json(&serde_json::json!({
                "ttl_seconds": 3600,
                "scopes": scopes,
            }))
            .send()
            .await
            .expect("exchange response")
            .error_for_status()
            .expect("exchange status")
            .json()
            .await
            .expect("exchange body");
        resp["token"].as_str().expect("session token").to_string()
    };

    (
        TestApp {
            _handle: handle,
            client,
            base,
            session_token,
        },
        dir,
    )
}

fn ws_id(path: &std::path::Path) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    URL_SAFE_NO_PAD.encode(path.to_string_lossy().as_bytes())
}

#[tokio::test]
async fn system_prompt_is_device_wide_and_round_trips() {
    // The prompt lives in the amuxd home, which is process-global. Pin it to a
    // scratch dir for the whole test, under the same lock the crate's other
    // env-moving tests take.
    let home_dir = tempfile::tempdir().unwrap();
    let home = home_dir.path();
    let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home);
    let backend: Arc<dyn Backend> = Arc::new(MockBackend::with_identity("team-test", "agent"));
    let (app, _dir) = test_app(backend, &["workspace:read", "workspace:write"]).await;
    let url = format!("{}/v1/system-prompt", app.base);

    let empty: Value = app
        .client
        .get(&url)
        .bearer_auth(&app.session_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(empty, serde_json::json!({ "prompt": "" }));

    let put = app
        .client
        .put(&url)
        .bearer_auth(&app.session_token)
        .json(&serde_json::json!({ "prompt": "  用中文回答\n" }))
        .send()
        .await
        .unwrap();
    assert_eq!(put.status(), 204);

    let got: Value = app
        .client
        .get(&url)
        .bearer_auth(&app.session_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(got["prompt"], "  用中文回答\n");
    assert_eq!(
        std::fs::read_to_string(home.join("system-prompt.md")).unwrap(),
        "  用中文回答\n"
    );
    // What runtimes receive: trimmed.
    assert_eq!(
        config::system_prompt::load_global_system_prompt(),
        "用中文回答"
    );
}

#[tokio::test]
async fn system_prompt_write_needs_scope_and_old_workspace_routes_are_gone() {
    let backend: Arc<dyn Backend> = Arc::new(MockBackend::with_identity("team-test", "agent"));
    let (app, _dir) = test_app(backend, &["workspace:read"]).await;

    let resp = app
        .client
        .put(format!("{}/v1/system-prompt", app.base))
        .bearer_auth(&app.session_token)
        .json(&serde_json::json!({ "prompt": "x" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403);

    let ws = tempfile::tempdir().unwrap();
    for leaf in ["instructions", "shortcuts"] {
        let resp = app
            .client
            .get(format!(
                "{}/v1/workspaces/{}/{leaf}",
                app.base,
                ws_id(ws.path())
            ))
            .bearer_auth(&app.session_token)
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            404,
            "/v1/workspaces/:id/{leaf} should be gone"
        );
    }
}

#[tokio::test]
async fn ensure_default_returns_existing_local_default() {
    let on_disk = tempfile::tempdir().unwrap();
    let mock = MockBackend::with_identity("team-test", "agent-actor");
    {
        let mut st = mock.state();
        st.agent_defaults.insert(
            "agent-actor".to_string(),
            AgentDefaults {
                default_agent_type: None,
                default_workspace_id: Some("ws-default".to_string()),
            },
        );
        st.workspaces_by_id.insert(
            "ws-default".to_string(),
            WorkspaceRow {
                id: "ws-default".to_string(),
                team_id: "team-test".to_string(),
                path: Some(on_disk.path().to_string_lossy().to_string()),
                archived: false,
                agent_id: Some("agent-actor".to_string()),
            },
        );
    }
    let backend: Arc<dyn Backend> = Arc::new(mock);
    let (app, _dir) = test_app(backend, &["workspace:write"]).await;
    let resp = app
        .client
        .post(format!("{}/v1/workspaces/ensure-default", app.base))
        .bearer_auth(&app.session_token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["workspace_id"], "ws-default");
    assert_eq!(
        body["path"].as_str().unwrap(),
        on_disk.path().to_string_lossy()
    );
    assert_eq!(body["is_default"], true);
}

#[tokio::test]
async fn ensure_default_is_unavailable_before_onboarding() {
    let backend: Arc<dyn Backend> = Arc::new(MockBackend::with_identity("", "agent-actor"));
    let (app, _dir) = test_app(backend, &["workspace:write"]).await;
    let resp = app
        .client
        .post(format!("{}/v1/workspaces/ensure-default", app.base))
        .bearer_auth(&app.session_token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 503);
}

/// A failed read of the agent's defaults is not "no default": the handler must
/// not create `~/<product name>` and promote it over the real default.
#[tokio::test]
async fn ensure_default_does_not_replace_the_default_when_the_cloud_read_fails() {
    let mock = MockBackend::with_identity("team-test", "agent-actor");
    mock.state().agent_defaults_error = Some("503 upstream".to_string());
    let state = mock.state.clone();
    let backend: Arc<dyn Backend> = Arc::new(mock);
    let (app, _dir) = test_app(backend, &["workspace:write"]).await;
    let resp = app
        .client
        .post(format!("{}/v1/workspaces/ensure-default", app.base))
        .bearer_auth(&app.session_token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 503);
    let st = state.lock().unwrap();
    assert!(
        st.default_workspace_ids.is_empty(),
        "default must not change"
    );
    assert!(st.upserted_workspaces.is_empty(), "no workspace registered");
}
