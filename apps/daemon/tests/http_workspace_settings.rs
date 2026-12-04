//! HTTP integration tests for the workspace routes the daemon took over from
//! the desktop (ADR-0017): `/v1/workspaces/:id/instructions`,
//! `/v1/workspaces/:id/shortcuts` and `POST /v1/workspaces/ensure-default`.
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
async fn instructions_round_trip_and_sync_claude_md() {
    let ws = tempfile::tempdir().unwrap();
    let backend: Arc<dyn Backend> = Arc::new(MockBackend::with_identity("team-test", "agent"));
    let (app, _dir) = test_app(backend, &["workspace:read", "workspace:write"]).await;
    let url = format!(
        "{}/v1/workspaces/{}/instructions",
        app.base,
        ws_id(ws.path())
    );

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
        .json(&serde_json::json!({ "prompt": "用中文回答" }))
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
    assert_eq!(got["prompt"], "用中文回答");
    assert!(config::claude_md_block_present_at(ws.path()));
}

#[tokio::test]
async fn shortcuts_round_trip() {
    let ws = tempfile::tempdir().unwrap();
    let backend: Arc<dyn Backend> = Arc::new(MockBackend::with_identity("team-test", "agent"));
    let (app, _dir) = test_app(backend, &["workspace:read", "workspace:write"]).await;
    let url = format!("{}/v1/workspaces/{}/shortcuts", app.base, ws_id(ws.path()));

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
    assert_eq!(empty, serde_json::json!({ "shortcuts": [] }));

    let items = serde_json::json!([{ "id": "a", "label": "Docs", "children": [] }]);
    let put = app
        .client
        .put(&url)
        .bearer_auth(&app.session_token)
        .json(&serde_json::json!({ "shortcuts": items }))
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
    assert_eq!(got["shortcuts"], items);
}

#[tokio::test]
async fn instructions_of_unknown_folder_is_404_and_write_needs_scope() {
    let backend: Arc<dyn Backend> = Arc::new(MockBackend::with_identity("team-test", "agent"));
    let (app, _dir) = test_app(backend, &["workspace:read"]).await;
    let missing = std::path::Path::new("/definitely/not/here/adr-0017");
    let resp = app
        .client
        .get(format!(
            "{}/v1/workspaces/{}/instructions",
            app.base,
            ws_id(missing)
        ))
        .bearer_auth(&app.session_token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);

    let ws = tempfile::tempdir().unwrap();
    let resp = app
        .client
        .put(format!(
            "{}/v1/workspaces/{}/shortcuts",
            app.base,
            ws_id(ws.path())
        ))
        .bearer_auth(&app.session_token)
        .json(&serde_json::json!({ "shortcuts": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403);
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
