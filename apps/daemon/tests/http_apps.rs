//! HTTP integration test for `POST /v1/apps/seed`.
//!
//! Spins the daemon HTTP server with a session token and checks that seeding
//! writes a compiled-in starter template into the checkout and commits it.
//! Seeding is entirely local: there is no template clone and no push, so no
//! git remote is involved.

#[path = "../src/backend/mod.rs"]
mod backend;
#[path = "../src/config/mod.rs"]
mod config;
// `http::cron` serves the daemon-owned scheduler (ADR-0010).
#[path = "../src/cron/mod.rs"]
mod cron;
// Same reason: `http::server` names `crate::device_id` for /v1/info.
#[path = "../src/device_id.rs"]
mod device_id;
#[path = "../src/documents_search/mod.rs"]
mod documents_search;
// Streaming download helper shared by runtime installers; integration-test
// crate roots only have the modules they declare here.
#[path = "../src/download_progress.rs"]
mod download_progress;
#[path = "../src/error.rs"]
mod error;
#[path = "../src/http/mod.rs"]
mod http;
// Same reason as `process_util` / `device_id`: `http::knowledge_inbox` reaches
// for `crate::knowledge`, and an integration-test crate root only has what it
// declares here.
#[path = "../src/daemon/server/knowledge.rs"]
mod knowledge;
#[path = "../src/daemon/server/memory.rs"]
mod memory;
#[path = "../src/mcp_probe.rs"]
mod mcp_probe;
#[path = "../src/mqtt/mod.rs"]
mod mqtt;
#[path = "../src/node_install/mod.rs"]
mod node_install;
#[path = "../src/pi_install/mod.rs"]
mod pi_install;
#[path = "../src/process_util.rs"]
mod process_util;
#[path = "../src/proto.rs"]
mod proto;
#[path = "../src/provider_config.rs"]
mod provider_config;
#[path = "../src/route_probe.rs"]
mod route_probe;
#[path = "../src/runtime/mod.rs"]
mod runtime;
#[path = "../src/sync/mod.rs"]
mod sync;
#[path = "../src/team_link.rs"]
mod team_link;
#[path = "../src/team_shared_env.rs"]
mod team_shared_env;
// `http::tools` and the pi host PATH both reach for `crate::tools_install`.
#[path = "../src/tools_install.rs"]
mod tools_install;
// Same reason as `device_id` above: the modules declared here carry
// `#[cfg(test)]` blocks that an integration-test crate compiles, and those name
// `crate::test_brand_env` — which resolves against this root, not the bin's.
#[path = "../src/test_brand_env.rs"]
mod test_brand_env;

use std::sync::Arc;
use std::time::Duration;

use backend::Backend;
use config::HttpConfig;
use http::runtime_adapter::RuntimeManagerAdapter;
use reqwest::Client;
use serde_json::Value;
use tokio::sync::Mutex;

struct TestApp {
    _handle: http::server::HttpHandle,
    client: Client,
    base: String,
    session_token: String,
}

async fn test_app() -> (TestApp, tempfile::TempDir) {
    test_app_inner(None).await
}

async fn test_app_inner(backend: Option<Arc<dyn Backend>>) -> (TestApp, tempfile::TempDir) {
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
    let dispatcher =
        sync::dispatch::SyncDispatcher::new(sync::secret_store::SecretStore::new(), None);
    let handle = http::spawn(
        cfg,
        http::server::metadata("actor".into(), "test"),
        runtime,
        None,
        None,
        dispatcher,
        None,
        backend,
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
    let resp: Value = client
        .post(format!("{base}/v1/auth/exchange"))
        .bearer_auth(&root)
        .json(&serde_json::json!({
            "ttl_seconds": 3600,
            "scopes": ["workspace:read", "workspace:write"]
        }))
        .send()
        .await
        .expect("exchange response")
        .error_for_status()
        .expect("exchange status")
        .json()
        .await
        .expect("exchange body");
    let session_token = resp["token"].as_str().expect("session token").to_string();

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

/// Files every compiled-in template ships (see `sync::app_templates`).
fn assert_seeded_checkout(workdir: &std::path::Path) {
    for rel in [
        "package.json",
        "pnpm-lock.yaml",
        "AGENTS.md",
        "teamclu.app.json",
    ] {
        assert!(
            workdir.join(rel).is_file(),
            "{rel} missing from seeded checkout"
        );
    }
}

/// Seeding writes a compiled-in template into the checkout.
///
/// It does NOT clone a template repo, does NOT push anywhere, and no longer
/// initialises a local repo — git is gone from the product. Template *content*
/// is covered by the unit tests in `sync::app_templates`; this asserts the HTTP
/// contract.
#[tokio::test]
async fn seed_app_writes_template() {
    let (app, dir) = test_app().await;

    // Fresh, non-existent target: the handler creates it.
    let workdir = dir.path().join("work");

    let resp = app
        .client
        .post(format!("{}/v1/apps/seed", app.base))
        .bearer_auth(&app.session_token)
        .json(&serde_json::json!({
            "appId": "app-test",
            "appName": "Test App",
            "appType": "static_web",
            "workspaceId": "ws-test",
            "workdir": workdir.to_str().unwrap(),
        }))
        .send()
        .await
        .expect("seed response");

    assert_eq!(resp.status(), 200, "expected 200, got {}", resp.status());
    let body: Value = resp.json().await.expect("json body");
    assert_eq!(body["status"], "ready");

    assert_seeded_checkout(&workdir);
}

/// Re-seeding an existing checkout is a documented no-op, so a wrecked app can
/// be repaired.
#[tokio::test]
async fn seed_app_is_idempotent() {
    let (app, dir) = test_app().await;
    let workdir = dir.path().join("work");

    let seed = || {
        app.client
            .post(format!("{}/v1/apps/seed", app.base))
            .bearer_auth(&app.session_token)
            .json(&serde_json::json!({
                "appId": "app-test",
                "appType": "static_web",
                "workdir": workdir.to_str().unwrap(),
            }))
            .send()
    };

    assert_eq!(seed().await.expect("first seed").status(), 200);
    assert_eq!(seed().await.expect("second seed").status(), 200);

    assert_seeded_checkout(&workdir);
}

/// A repo URL means "import this", so the starter template must not be written
/// — not even when the clone never happens because the URL is unusable.
///
/// `ext::` is a git remote-helper that runs a command; the daemon rejects it
/// before `git` is spawned, and the app is left with nothing rather than with a
/// template the user did not ask for.
#[tokio::test]
async fn seed_with_an_unusable_repo_url_writes_nothing() {
    let (app, dir) = test_app().await;
    let workdir = dir.path().join("work");

    let resp = app
        .client
        .post(format!("{}/v1/apps/seed", app.base))
        .bearer_auth(&app.session_token)
        .json(&serde_json::json!({
            "appId": "app-test",
            "appName": "Test App",
            "appType": "static_web",
            "workdir": workdir.to_str().unwrap(),
            "gitRemoteUrl": "ext::sh -c whoami",
        }))
        .send()
        .await
        .expect("seed response");

    assert_eq!(resp.status(), 422, "expected a validation error");
    let body: Value = resp.json().await.expect("json body");
    assert_eq!(body["code"], "validation_failed");
    assert!(
        !workdir.join("AGENTS.md").exists(),
        "an import must never fall back to the template"
    );
}

#[tokio::test]
async fn seed_app_requires_scope() {
    let (app, dir) = test_app().await;
    // Mint a token without workspace:write.
    let token_path = dir.path().join("token");
    let root = std::fs::read_to_string(&token_path)
        .unwrap()
        .trim()
        .to_owned();
    let resp: Value = app
        .client
        .post(format!("{}/v1/auth/exchange", app.base))
        .bearer_auth(&root)
        .json(&serde_json::json!({
            "ttl_seconds": 3600,
            "scopes": ["workspace:read"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let read_only = resp["token"].as_str().unwrap();

    let resp = app
        .client
        .post(format!("{}/v1/apps/seed", app.base))
        .bearer_auth(read_only)
        .json(&serde_json::json!({
            "workdir": dir.path().join("nope").to_str().unwrap(),
            "gitRemoteUrl": "https://example.com/x.git"
        }))
        .send()
        .await
        .expect("response");
    assert_eq!(resp.status(), 403);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["code"], "forbidden");
}

// ─── /v1/app-ops ────────────────────────────────────────────────────────────

const LIVE_APP_ID: &str = "00000000-0000-4000-8000-0000000000a1";
const DRAFT_APP_ID: &str = "00000000-0000-4000-8000-0000000000a2";

/// A Cloud API that knows one live app, `LIVE_APP_ID` ("Notes"), and one that was
/// never deployed, `DRAFT_APP_ID`. Every route insists on the mock backend's token, so a
/// call that went out on anything else fails loudly.
async fn fake_cloud() -> String {
    use axum::{extract::Path, http::HeaderMap, http::StatusCode, routing::get, Json, Router};

    fn authed(headers: &HeaderMap) -> Result<(), StatusCode> {
        (headers["authorization"] == "Bearer mock-token")
            .then_some(())
            .ok_or(StatusCode::UNAUTHORIZED)
    }
    fn row(id: &str) -> Value {
        match id {
            LIVE_APP_ID => serde_json::json!({
                "id": LIVE_APP_ID, "teamId": "team-mock", "environmentMode": "legacy", "name": "Notes", "slug": "notes",
                "fcStatus": "live", "provisionStatus": "ready",
                "publicUrl": "https://notes.apps.test",
                "createdByActorId": "m-owner", "visibility": "personal",
                "authMode": "platform", "authScope": "all",
                "authRules": [{ "path": "/health", "auth": "public" }],
            }),
            _ => serde_json::json!({
                "id": id, "teamId": "team-mock", "environmentMode": "legacy", "name": "Draft", "slug": "draft",
                "fcStatus": "not_deployed", "provisionStatus": "ready",
            }),
        }
    }

    let router = Router::new()
        .route(
            "/v1/apps",
            get(|headers: HeaderMap, axum::extract::RawQuery(q): axum::extract::RawQuery| async move {
                authed(&headers)?;
                assert_eq!(q.as_deref(), Some("teamId=team-mock&limit=100"));
                Ok::<_, StatusCode>(Json(serde_json::json!({ "items": [row(LIVE_APP_ID), row(DRAFT_APP_ID)] })))
            }),
        )
        .route(
            "/v1/apps/:id",
            get(|headers: HeaderMap, Path(id): Path<String>| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>(Json(row(&id)))
            })
            .patch(
                |headers: HeaderMap, Path(id): Path<String>, Json(patch): Json<Value>| async move {
                    authed(&headers)?;
                    let mut updated = row(&id);
                    for (k, v) in patch.as_object().cloned().unwrap_or_default() {
                        updated[k] = v;
                    }
                    Ok::<_, StatusCode>(Json(updated))
                },
            )
            .delete(|headers: HeaderMap| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>(StatusCode::NO_CONTENT)
            }),
        )
        .route(
            "/v1/teams/:team/actors",
            get(|headers: HeaderMap| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>(Json(serde_json::json!({ "items": [
                    { "id": "m-owner", "kind": "member", "displayName": "Owner" },
                    { "id": "m-li", "kind": "member", "displayName": "李雷" },
                    { "id": "m-wang", "kind": "member", "displayName": "王芳" },
                    { "id": "g-bot", "kind": "agent", "displayName": "Bot", "agentOwnerMemberId": "m-wang" },
                ] })))
            }),
        )
        .route(
            "/v1/apps/:id/access",
            get(|headers: HeaderMap| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>(Json(serde_json::json!({ "items": [
                    { "memberId": "m-li", "permissionLevel": "read", "displayName": "李雷", "actorType": "member", "inherited": false },
                ] })))
            }),
        )
        .route(
            "/v1/apps/:id/access/:member",
            axum::routing::put(
                |headers: HeaderMap, Path((id, member)): Path<(String, String)>, Json(body): Json<Value>| async move {
                    authed(&headers)?;
                    if id == DRAFT_APP_ID {
                        return Ok::<_, StatusCode>((
                            StatusCode::FORBIDDEN,
                            Json(serde_json::json!({ "error": { "code": "inherited_access_not_allowed", "message": "inherited" } })),
                        ));
                    }
                    Ok((
                        StatusCode::OK,
                        Json(serde_json::json!({ "memberId": member, "permissionLevel": body["permissionLevel"] })),
                    ))
                },
            ),
        )
        .route(
            "/v1/apps/:id/storage/objects",
            get(|headers: HeaderMap, axum::extract::RawQuery(q): axum::extract::RawQuery| async move {
                authed(&headers)?;
                assert_eq!(q.as_deref(), Some("limit=100&prefix=uploads%2F&delimiter=%2F"));
                Ok::<_, StatusCode>(Json(serde_json::json!({
                    "folders": ["uploads/2026/"],
                    "items": [{ "path": "uploads/a.png", "size": 3 }],
                    "nextCursor": null, "canWrite": true,
                })))
            }),
        )
        .route(
            "/v1/apps/:id/storage/sign-upload",
            axum::routing::post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                authed(&headers)?;
                assert_eq!(body, serde_json::json!({ "path": "img/logo.png", "contentType": "image/png" }));
                Ok::<_, StatusCode>(Json(serde_json::json!({
                    "path": "img/logo.png", "url": "https://bucket.test/put?sig", "expiresIn": 600,
                })))
            }),
        )
        .route(
            "/v1/apps/:id/storage/purge",
            axum::routing::post(|headers: HeaderMap| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>(Json(serde_json::json!({ "deleted": 7 })))
            }),
        )
        .route(
            "/v1/apps/:id/undeploy",
            axum::routing::post(|headers: HeaderMap, Path(id): Path<String>| async move {
                authed(&headers)?;
                // Draft is slow: the CLI's first reply comes back while it runs.
                if id == DRAFT_APP_ID {
                    tokio::time::sleep(Duration::from_millis(1500)).await;
                }
                Ok::<_, StatusCode>(Json(serde_json::json!({
                    "app": row(&id), "operation": { "status": "succeeded" },
                })))
            }),
        )
        .route(
            "/v1/apps/:id/sessions",
            get(|headers: HeaderMap| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>(Json(serde_json::json!({
                    "items": [{ "id": "s1", "title": "改首页", "lastMessageAt": "2026-11-26T08:00:00Z" }],
                })))
            }),
        )
        .route(
            "/v1/apps/:id/runtime-info",
            get(|headers: HeaderMap, axum::extract::RawQuery(q): axum::extract::RawQuery| async move {
                authed(&headers)?;
                assert_eq!(q.as_deref(), Some("language=node"));
                Ok::<_, StatusCode>(Json(serde_json::json!({ "currentDeployment": null, "runtimes": ["nodejs20"] })))
            }),
        )
        .route(
            "/v1/apps/:id/env",
            get(|headers: HeaderMap| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>(Json(serde_json::json!({
                    "canWrite": true,
                    "items": [{ "key": "STRIPE_KEY", "isSecret": true, "value": null }],
                })))
            }),
        )
        .route(
            "/v1/apps/:id/env/:key",
            axum::routing::put(
                |headers: HeaderMap, Path((_, key)): Path<(String, String)>, Json(body): Json<Value>| async move {
                    authed(&headers)?;
                    let secret = body["isSecret"] == true;
                    Ok::<_, StatusCode>(Json(serde_json::json!({
                        "key": key, "isSecret": secret,
                        "value": if secret { Value::Null } else { body["value"].clone() },
                    })))
                },
            ),
        )
        .route(
            "/v1/apps/:id/cron-jobs",
            get(|headers: HeaderMap| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>(Json(serde_json::json!({
                    "items": [{ "id": "11111111-1111-1111-1111-111111111111", "name": "nightly", "enabled": true }],
                })))
            }),
        )
        .route(
            "/v1/apps/:id/cron-jobs/:job/run",
            axum::routing::post(
                |headers: HeaderMap, Path((_, job)): Path<(String, String)>| async move {
                    authed(&headers)?;
                    assert_eq!(job, "11111111-1111-1111-1111-111111111111");
                    Ok::<_, StatusCode>(Json(serde_json::json!({ "status": "succeeded", "responseStatus": 200 })))
                },
            ),
        )
        .route(
            "/v1/apps/:id/custom-domain/verify",
            axum::routing::post(|headers: HeaderMap| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>((
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({ "error": { "code": "dns_not_visible", "message": "TXT record not found" } })),
                ))
            }),
        )
        .route(
            "/v1/apps/:id/data/tables",
            get(|headers: HeaderMap| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>(Json(serde_json::json!({
                    "items": [{ "name": "orders", "primaryKey": ["tenant", "id"] }],
                })))
            }),
        )
        .route(
            "/v1/apps/:id/data/tables/:table/rows/:key",
            axum::routing::delete(
                |headers: HeaderMap, Path((_, table, key)): Path<(String, String, String)>| async move {
                    authed(&headers)?;
                    assert_eq!(table, "orders");
                    // ["acme",42], unpadded base64url, in the catalog's key order.
                    assert_eq!(key, "WyJhY21lIiw0Ml0");
                    Ok::<_, StatusCode>(StatusCode::NO_CONTENT)
                },
            ),
        )
        .route(
            "/v1/apps/:id/logs",
            get(|headers: HeaderMap| async move {
                authed(&headers)?;
                Ok::<_, StatusCode>(Json(
                    serde_json::json!({ "items": [{ "message": "listening on :9000" }], "truncated": false }),
                ))
            }),
        )
        .route(
            "/v1/apps/:id/fc-observability",
            get(|headers: HeaderMap, axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                authed(&headers)?;
                assert_eq!(query["kind"], "invocations");
                assert_eq!(query["from"], "2026-12-11T17:40:00+08:00");
                assert_eq!(query["requestId"], "req-1");
                assert_eq!(query["path"], "/inventory stock");
                assert!(!query.contains_key("functionName"));
                Ok::<_, StatusCode>(Json(serde_json::json!({
                    "status": "partial", "truncated": true, "nextCursor": "next-page",
                    "items": [{ "requestId": "req-1", "instanceId": "c-1" }]
                })))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{addr}")
}

async fn app_ops(app: &TestApp, body: Value) -> (u16, Value) {
    let resp = app
        .client
        .post(format!("{}/v1/app-ops", app.base))
        .bearer_auth(&app.session_token)
        .json(&body)
        .send()
        .await
        .expect("app-ops response");
    let status = resp.status().as_u16();
    (status, resp.json().await.expect("app-ops body"))
}

/// The contract envelope's `data`, asserting the call succeeded.
fn data_of(status: u16, body: &Value) -> Value {
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["v"], 1, "{body}");
    assert_eq!(body["ok"], true, "{body}");
    body["data"].clone()
}

/// The contract envelope's `error`, asserting the call failed with `exit`.
fn error_of(status: u16, body: &Value, exit: i64) -> Value {
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["v"], 1, "{body}");
    assert_eq!(body["ok"], false, "{body}");
    assert_eq!(body["error"]["exit"], exit, "{body}");
    body["error"].clone()
}

/// `amuxd app ls` / `logs` / `whoami` run the shared flows on the daemon's own token.
#[tokio::test]
async fn app_ops_runs_the_shared_flows_as_the_daemon_agent() {
    let backend = backend::mock::MockBackend::new();
    backend.state().cloud_base_url = Some(fake_cloud().await);
    let (app, _dir) = test_app_inner(Some(Arc::new(backend))).await;

    let (status, body) = app_ops(&app, serde_json::json!({ "action": "list" })).await;
    let listed = data_of(status, &body);
    assert_eq!(listed["team_id"], "team-mock");
    assert_eq!(listed["apps"][0]["url"], "https://notes.apps.test");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "logs", "appName": "notes", "sinceMinutes": 5 }),
    )
    .await;
    let logs = data_of(status, &body);
    assert_eq!(logs["app_id"], LIVE_APP_ID);
    assert_eq!(logs["since_minutes"], 5);
    assert_eq!(logs["entries"][0]["message"], "listening on :9000");

    let (status, body) = app_ops(&app, serde_json::json!({ "action": "whoami" })).await;
    let me = data_of(status, &body);
    assert_eq!(me["principal"], "daemon_agent");
    assert_eq!(me["teamId"], "team-mock");
}

/// A flow that says no answers with a stable code, its whole sentence, the
/// exit status it stands for, and the next step as a CLI command.
#[tokio::test]
async fn app_ops_refusals_carry_the_cli_next_step() {
    let backend = backend::mock::MockBackend::new();
    backend.state().cloud_base_url = Some(fake_cloud().await);
    let (app, _dir) = test_app_inner(Some(Arc::new(backend))).await;

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "logs", "appId": DRAFT_APP_ID }),
    )
    .await;
    let e = error_of(status, &body, 6);
    assert_eq!(e["code"], "app_not_deployed");
    let message = e["message"].as_str().unwrap();
    assert!(message.contains("never been deployed"), "{message}");
    assert!(message.contains("`amuxd app deploy`"), "{message}");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "status", "appName": "nope" }),
    )
    .await;
    assert_eq!(error_of(status, &body, 5)["code"], "app_not_found");

    let (status, body) = app_ops(&app, serde_json::json!({ "action": "publish" })).await;
    let e = error_of(status, &body, 2);
    assert_eq!(e["code"], "unknown_action");
    assert_eq!(e["next"], "amuxd app --help");
}

/// No cloud session to act on: a daemon that was never onboarded says so
/// instead of failing on the first request.
#[tokio::test]
async fn app_ops_needs_an_onboarded_daemon() {
    let (app, _dir) = test_app_inner(Some(Arc::new(backend::mock::MockBackend::new()))).await;
    let (status, body) = app_ops(&app, serde_json::json!({ "action": "list" })).await;
    let e = error_of(status, &body, 7);
    assert_eq!(e["code"], "daemon_not_onboarded");
    assert_eq!(e["next"], "amuxd init");
}

/// `update` reaches the row; `delete` refuses an app inferred from a directory
/// and one not confirmed, and goes through only when both are given.
#[tokio::test]
async fn app_ops_update_and_the_delete_guards() {
    let backend = backend::mock::MockBackend::new();
    backend.state().cloud_base_url = Some(fake_cloud().await);
    let (app, _dir) = test_app_inner(Some(Arc::new(backend))).await;

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "update", "appId": LIVE_APP_ID, "visibility": "team" }),
    )
    .await;
    assert_eq!(data_of(status, &body)["app"]["visibility"], "team");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "update", "appId": LIVE_APP_ID, "authMode": "third" }),
    )
    .await;
    assert_eq!(error_of(status, &body, 2)["code"], "invalid_auth_mode");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "delete", "workspacePath": "/work/notes", "confirm": true }),
    )
    .await;
    assert_eq!(error_of(status, &body, 2)["code"], "explicit_app_required");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "undeploy", "workspacePath": "/work/notes" }),
    )
    .await;
    assert_eq!(error_of(status, &body, 2)["code"], "explicit_app_required");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "delete", "appId": LIVE_APP_ID }),
    )
    .await;
    let e = error_of(status, &body, 2);
    assert!(e["message"].as_str().unwrap().contains("--yes"));

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "delete", "appId": LIVE_APP_ID, "confirm": true }),
    )
    .await;
    assert_eq!(data_of(status, &body)["action"], "delete");
}

/// The resource groups run on the same envelope: env, cron by name, a domain
/// whose DNS is not visible yet, a row addressed by its primary key.
#[tokio::test]
async fn app_ops_resource_groups() {
    let backend = backend::mock::MockBackend::new();
    backend.state().cloud_base_url = Some(fake_cloud().await);
    let (app, _dir) = test_app_inner(Some(Arc::new(backend))).await;

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "env_list", "appId": LIVE_APP_ID }),
    )
    .await;
    let env = data_of(status, &body);
    assert_eq!(env["variables"][0]["key"], "STRIPE_KEY");
    assert_eq!(env["variables"][0]["value"], Value::Null);

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "env_set", "appId": LIVE_APP_ID,
            "args": { "key": "STRIPE_KEY", "value": "sk_live", "isSecret": true } }),
    )
    .await;
    let set = data_of(status, &body);
    assert_eq!(
        set["variable"]["value"],
        Value::Null,
        "a secret is never echoed"
    );
    assert!(set["note"].as_str().unwrap().contains("`amuxd app deploy`"));

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "cron_run", "appId": LIVE_APP_ID, "args": { "job": "nightly" } }),
    )
    .await;
    assert_eq!(data_of(status, &body)["outcome"]["status"], "succeeded");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "cron_run", "appId": LIVE_APP_ID, "args": { "job": "weekly" } }),
    )
    .await;
    assert_eq!(error_of(status, &body, 5)["code"], "no_such_name");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "domain_verify", "appId": LIVE_APP_ID }),
    )
    .await;
    let e = error_of(status, &body, 6);
    assert_eq!(e["code"], "dns_not_visible");
    assert_eq!(e["retryable"], true);

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "data_delete", "appId": LIVE_APP_ID,
            "args": { "table": "orders", "key": { "id": 42, "tenant": "acme" } } }),
    )
    .await;
    assert_eq!(data_of(status, &body)["action"], "delete_row");
}

#[tokio::test]
async fn app_ops_fc_preserves_filters_and_pagination() {
    let backend = backend::mock::MockBackend::new();
    backend.state().cloud_base_url = Some(fake_cloud().await);
    let (app, _dir) = test_app_inner(Some(Arc::new(backend))).await;
    let (status, body) = app_ops(
        &app,
        serde_json::json!({
            "action": "fc", "appId": LIVE_APP_ID,
            "args": {
                "kind": "invocations", "from": "2026-12-11T17:40:00+08:00", "to": "2026-12-11T17:45:00+08:00",
                "requestId": "req-1", "path": "/inventory stock", "functionName": "other-app"
            }
        }),
    )
    .await;
    let data = data_of(status, &body);
    assert_eq!(data["items"][0]["instanceId"], "c-1");
    assert_eq!(data["status"], "partial");
    assert_eq!(data["truncated"], true);
    assert_eq!(data["nextCursor"], "next-page");
}

/// Long operations run in the daemon: a quick one answers within the grace
/// second, a slow one answers `running` and `op_wait` sees it end.
#[tokio::test]
async fn app_ops_long_operations_run_in_the_daemon() {
    let backend = backend::mock::MockBackend::new();
    backend.state().cloud_base_url = Some(fake_cloud().await);
    let (app, _dir) = test_app_inner(Some(Arc::new(backend))).await;

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "undeploy", "appId": LIVE_APP_ID }),
    )
    .await;
    let quick = data_of(status, &body);
    assert_eq!(quick["state"], "succeeded", "{quick}");
    assert_eq!(quick["result"]["complete"], true);
    assert_eq!(quick["app"]["id"], LIVE_APP_ID);

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "undeploy", "appId": DRAFT_APP_ID }),
    )
    .await;
    let slow = data_of(status, &body);
    assert_eq!(slow["state"], "running");
    let op = slow["op"].as_str().unwrap().to_string();

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "status", "appId": DRAFT_APP_ID }),
    )
    .await;
    assert_eq!(data_of(status, &body)["active_ops"][0]["op"], op.as_str());

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "op_wait", "args": { "op": op, "timeoutS": 10 } }),
    )
    .await;
    let ended = data_of(status, &body);
    assert_eq!(ended["state"], "succeeded");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "op_list", "args": { "active": false } }),
    )
    .await;
    assert_eq!(data_of(status, &body)["ops"].as_array().unwrap().len(), 2);

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "op_status", "args": { "op": "op_nope" } }),
    )
    .await;
    assert_eq!(error_of(status, &body, 5)["code"], "no_such_op");
}

/// Exercise the real CLI and in-process build handlers against a local forge
/// and a loopback Cloud API. The provider fixture serves the last finalized
/// revision so a failed deploy cannot pass by merely changing status.
#[cfg(unix)]
#[tokio::test]
async fn app_cli_deploy_refuses_stale_checkouts_and_head_changes() {
    use axum::{
        routing::{get, post, put},
        Json, Router,
    };
    use serde_json::json;
    use std::{
        io::{Cursor, Read},
        path::Path,
        process::Command,
    };

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    }

    fn advance(dir: &Path, body: &str) -> String {
        std::fs::write(dir.join("app.py"), body).unwrap();
        git(dir, &["add", "app.py"]);
        git(dir, &["commit", "-m", "advance"]);
        git(dir, &["push", "origin", "main"]);
        git(dir, &["rev-parse", "HEAD"])
    }

    // Give the daemon and CLI the same home without changing the environment
    // of the other integration tests, which run in parallel.
    const CHILD_HOME: &str = "TEAMCLU_TEST_DEPLOY_CHILD_HOME";
    let Some(amuxd_home) = std::env::var_os(CHILD_HOME) else {
        let home = tempfile::tempdir().unwrap();
        let amuxd_home = home.path().join("daemon");
        let output = tokio::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "app_cli_deploy_refuses_stale_checkouts_and_head_changes",
                "--nocapture",
            ])
            .env(CHILD_HOME, &amuxd_home)
            .env("AMUXD_HOME", &amuxd_home)
            .output()
            .await
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout}\n{stderr}"
        );
        return;
    };
    let amuxd_home = std::path::PathBuf::from(amuxd_home);
    let root = amuxd_home.parent().unwrap();
    let bare = root.join("origin.git");
    git(
        root,
        &["init", "--bare", "--initial-branch=main", "origin.git"],
    );
    git(root, &["clone", bare.to_str().unwrap(), "a"]);
    let a = root.join("a");
    git(&a, &["config", "user.name", "Deploy test"]);
    git(&a, &["config", "user.email", "deploy@example.test"]);
    git(&a, &["config", "commit.gpgsign", "false"]);
    std::fs::write(a.join(".gitignore"), ".output/\n").unwrap();
    std::fs::write(
        a.join("teamclu.app.json"),
        json!({
            "build": {"kind":"python","output":".output","command":"mkdir -p .output && cp app.py .output/"},
            "start": {"fcRuntime":"custom.debian12","command":["python3"],"args":["app.py"],"port":9000,"layers":[]}
        }).to_string(),
    ).unwrap();
    git(&a, &["add", ".gitignore", "teamclu.app.json"]);
    let original = advance(&a, "print('baseline')");
    git(root, &["clone", bare.to_str().unwrap(), "b"]);
    let b = root.join("b");
    // Serve only the temporary bare repository. Both the configured and
    // effective origin must match the credential, including after a build.
    let addr = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    // Own the server process directly. The git wrapper can leave the
    // daemon running with the parent test's output pipes open.
    let server = Path::new(&git(root, &["--exec-path"])).join("git-daemon");
    let mut forge = tokio::process::Command::new(server)
        .args(["--listen=127.0.0.1", "--export-all", "--strict-paths"])
        .arg(format!("--port={}", addr.port()))
        .arg(format!("--base-path={}", root.display()))
        .arg(&bare)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let remote = format!("git://{addr}/origin.git");
    git(&b, &["remote", "set-url", "origin", &remote]);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            assert!(forge.try_wait().unwrap().is_none(), "Git daemon exited");
            if tokio::net::TcpStream::connect(addr).await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("local Git daemon did not start");

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cloud = format!("http://{}", listener.local_addr().unwrap());
    let upload = format!("{cloud}/upload");
    let a = Arc::new(a);
    let events = Arc::new(std::sync::Mutex::new(Vec::<(&str, String)>::new()));
    let live = Arc::new(std::sync::Mutex::new(String::new()));
    let uploaded = Arc::new(std::sync::Mutex::new(None));
    let advance_at_start = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let advance_at_credential = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let router = Router::new()
        .route(&format!("/v1/apps/{LIVE_APP_ID}"), get(|| async { Json(json!({
            "id":LIVE_APP_ID,"teamId":"team-mock","environmentMode":"legacy","name":"Deploy test","provisionStatus":"ready",
            "gitAuthKind":"gitea_deploy_key","fcStatus":"live",
        })) }).patch(|| async { Json(json!({})) }))
        .route(&format!("/v1/apps/{LIVE_APP_ID}/git-head"), get({
            let bare = bare.clone();
            move || async move { Json(json!({"sha":git(&bare, &["rev-parse","HEAD"])})) }
        }))
        .route(&format!("/v1/apps/{LIVE_APP_ID}/deploy/preflight"), post({
            let events = events.clone();
            move |Json(body): Json<Value>| async move {
                assert_eq!(body["revision"], body["gitCommitSha"]);
                events.lock().unwrap().push(("preflight", body["revision"].as_str().unwrap().into()));
                Json(json!({"token":"test-deploy","preview":{}}))
            }
        }))
        .route(&format!("/v1/apps/{LIVE_APP_ID}/deploy"), post({
            let events = events.clone();
            let a = a.clone();
            let advance_at_start = advance_at_start.clone();
            move |Json(body): Json<Value>| async move {
                assert_eq!(body["preflightToken"], "test-deploy");
                if advance_at_start.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    advance(&a, "print('pushed before deploy start')");
                }
                let revision = body["revision"].as_str().unwrap();
                if git(&a, &["ls-remote", "origin", "HEAD"]).split_whitespace().next() != Some(revision) {
                    return (axum::http::StatusCode::CONFLICT, Json(json!({
                        "error": {"code":"revision_mismatch","message":"Gitea HEAD changed after preflight"}
                    })));
                }
                events.lock().unwrap().push(("start", revision.into()));
                (axum::http::StatusCode::OK, Json(json!({
                    "deployToken":"test-deploy", "presignedPut":upload
                })))
            }
        }))
        .route(&format!("/v1/apps/{LIVE_APP_ID}/git-credential"), get({
            let a = a.clone();
            let advance_at_credential = advance_at_credential.clone();
            move || async move {
                if advance_at_credential.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    advance(&a, "print('racing push')");
                }
                Json(json!({"remoteUrl":remote,"privateKeyPem":"unused by local Git transport"}))
            }
        }))
        .route("/upload", put({
                let events = events.clone();
                let uploaded = uploaded.clone();
                move |body: axum::body::Bytes| async move {
                    let mut archive = zip::ZipArchive::new(Cursor::new(body)).unwrap();
                    let mut source = String::new();
                    archive.by_name("app.py").unwrap().read_to_string(&mut source).unwrap();
                    *uploaded.lock().unwrap() = Some(source);
                events.lock().unwrap().push(("upload", String::new()));
                axum::http::StatusCode::OK
            }
        }))
        .route(&format!("/v1/apps/{LIVE_APP_ID}/deploy/finalize"), post({
            let events = events.clone();
                let live = live.clone();
                let uploaded = uploaded.clone();
                move |Json(body): Json<Value>| async move {
                assert_eq!(body["gitCommitSha"], body["revision"]);
                let revision = body["revision"].as_str().unwrap();
                events.lock().unwrap().push(("finalize", revision.into()));
                    *live.lock().unwrap() = uploaded.lock().unwrap().take().unwrap();
                Json(json!({"id":LIVE_APP_ID,"fcStatus":"live","gitCommitSha":revision}))
            }
        }))
        .route("/live", get(move || async move { live.lock().unwrap().clone() }));
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let backend = backend::mock::MockBackend::new();
    backend.state().cloud_base_url = Some(cloud.clone());
    let (app, control) = test_app_inner(Some(Arc::new(backend))).await;
    sync::app_workdir::set_override("team-mock", LIVE_APP_ID, &b).unwrap();
    let port = config::DaemonConfig::http_port_path();
    let token = config::DaemonConfig::http_token_path();
    std::fs::create_dir_all(port.parent().unwrap()).unwrap();
    std::fs::copy(control.path().join("port"), port).unwrap();
    std::fs::copy(control.path().join("token"), token).unwrap();

    let deploy = || async {
        let out = tokio::process::Command::new(env!("CARGO_BIN_EXE_amuxd"))
            .current_dir(&b)
            .env("AMUXD_HOME", &amuxd_home)
            .env_remove(teamclu_runtime_env::TEAMCLU_RUNTIME_CONTEXT_SOCK_ENV)
            .args(["app", "deploy", "--id", LIVE_APP_ID])
            .output()
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&out.stdout)
            .unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&out.stderr)));
        (out.status.code(), body)
    };

    let (status, published) = deploy().await;
    assert_eq!(status, Some(0), "{published}");
    assert_eq!(published["data"]["app"]["git_commit_sha"], original);
    assert_eq!(
        events.lock().unwrap().drain(..).collect::<Vec<_>>(),
        [
            ("preflight", original.clone()),
            ("start", original.clone()),
            ("upload", String::new()),
            ("finalize", original.clone()),
        ]
    );

    let remote_head = advance(&a, "print('new remote version')");
    let mut stale_errors = Vec::new();
    for dirty in [false, true] {
        if dirty {
            std::fs::write(b.join("app.py"), "print('local edits')").unwrap();
        }
        let (status, rejected) = deploy().await;
        assert_eq!(status, Some(6), "{rejected}");
        assert_eq!(
            rejected["error"]["code"], "checkout_not_pushed",
            "{rejected}"
        );
        assert!(events.lock().unwrap().is_empty(), "{rejected}");
        assert_eq!(git(&b, &["rev-parse", "HEAD"]), original);
        assert_eq!(
            git(&a, &["ls-remote", "origin", "HEAD"])
                .split_whitespace()
                .next(),
            Some(remote_head.as_str())
        );
        assert_eq!(
            std::fs::read_to_string(b.join("app.py")).unwrap(),
            if dirty {
                "print('local edits')"
            } else {
                "print('baseline')"
            }
        );
        eprintln!("stale checkout (dirty={dirty}): remote={remote_head}, local={original}, before preflight, {}", rejected["error"]["code"]);
        stale_errors.push(rejected);
    }

    std::fs::write(b.join("app.py"), "print('baseline')").unwrap();
    git(&b, &["pull", "--ff-only"]);
    advance_at_start.store(true, std::sync::atomic::Ordering::SeqCst);
    let (status, start_race) = deploy().await;
    assert_eq!(status, Some(6), "{start_race}");
    assert_eq!(
        start_race["error"]["code"], "revision_mismatch",
        "{start_race}"
    );
    assert_eq!(
        events.lock().unwrap().drain(..).collect::<Vec<_>>(),
        [("preflight", remote_head.clone()),]
    );
    assert_eq!(git(&b, &["rev-parse", "HEAD"]), remote_head);
    git(&b, &["pull", "--ff-only"]);
    let build_revision = git(&b, &["rev-parse", "HEAD"]);
    advance_at_credential.store(true, std::sync::atomic::Ordering::SeqCst);
    let (status, raced) = deploy().await;
    assert_eq!(status, Some(6), "{raced}");
    assert_eq!(
        events.lock().unwrap().as_slice(),
        [
            ("preflight", build_revision.clone()),
            ("start", build_revision.clone()),
        ]
    );
    assert_eq!(git(&b, &["rev-parse", "HEAD"]), build_revision);
    assert_eq!(raced["error"]["code"], "build_failed", "{raced}");
    assert_eq!(
        app.client
            .get(format!("{cloud}/live"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "print('baseline')"
    );

    forge.kill().await.unwrap();
    eprintln!("start refused pinned {remote_head}; build refused pinned {build_revision}; still serving {original}");
    for rejected in stale_errors.iter().chain([&start_race, &raced]) {
        let message = rejected["error"]["message"].as_str().unwrap();
        assert!(
            message.contains("git pull --ff-only") && message.contains("local changes"),
            "{rejected}"
        );
    }
}

/// `runtime`, `sessions` and `checkout where|bind|move` — the app as this
/// machine sees it.
#[tokio::test]
async fn app_ops_runtime_sessions_and_checkout() {
    let backend = backend::mock::MockBackend::new();
    backend.state().cloud_base_url = Some(fake_cloud().await);
    let (app, dir) = test_app_inner(Some(Arc::new(backend))).await;
    let call = |action: &str, args: Value| serde_json::json!({ "action": action, "appId": LIVE_APP_ID, "args": args });

    let (status, body) = app_ops(&app, call("sessions", Value::Null)).await;
    assert_eq!(data_of(status, &body)["sessions"][0]["title"], "改首页");

    let (status, body) = app_ops(
        &app,
        call("runtime", serde_json::json!({ "language": "node" })),
    )
    .await;
    let rt = data_of(status, &body);
    assert_eq!(rt["runtime"]["runtimes"][0], "nodejs20");
    assert!(rt["this_machine"]["os"].is_string(), "{rt}");

    let (status, body) = app_ops(
        &app,
        call("runtime", serde_json::json!({ "language": "cobol" })),
    )
    .await;
    assert_eq!(error_of(status, &body, 2)["code"], "invalid_language");

    let folder = dir.path().join("notes-code");
    std::fs::create_dir_all(&folder).unwrap();
    let (status, body) = app_ops(
        &app,
        call(
            "checkout_bind",
            serde_json::json!({ "dir": folder.to_str().unwrap() }),
        ),
    )
    .await;
    let bound = data_of(status, &body);
    assert_eq!(bound["workdir"], folder.to_str().unwrap());

    let (status, body) = app_ops(&app, call("checkout_where", Value::Null)).await;
    let here = data_of(status, &body);
    assert_eq!(here["workdir"], folder.to_str().unwrap());
    assert_eq!(here["exists"], true);

    // Moving the checkout the caller stands in is refused before anything moves.
    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "checkout_move", "appId": LIVE_APP_ID,
            "workspacePath": folder.join("src").to_str().unwrap(),
            "args": { "dir": dir.path().join("moved").to_str().unwrap() } }),
    )
    .await;
    assert_eq!(error_of(status, &body, 6)["code"], "moves_own_checkout");
    assert!(folder.is_dir());

    let (status, body) = app_ops(
        &app,
        call(
            "checkout_bind",
            serde_json::json!({ "dir": "/definitely/not/here" }),
        ),
    )
    .await;
    assert_eq!(error_of(status, &body, 5)["code"], "dir_not_found");
}

/// `amuxd app files`: the daemon lists, signs and deletes; purge needs the
/// app named outright and --yes.
#[tokio::test]
async fn app_ops_files() {
    let backend = backend::mock::MockBackend::new();
    backend.state().cloud_base_url = Some(fake_cloud().await);
    let (app, _dir) = test_app_inner(Some(Arc::new(backend))).await;

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "files_ls", "appId": LIVE_APP_ID, "args": { "prefix": "uploads/" } }),
    )
    .await;
    let ls = data_of(status, &body);
    assert_eq!(ls["files"][0]["path"], "uploads/a.png");
    assert_eq!(ls["folders"][0], "uploads/2026/");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "files_sign_upload", "appId": LIVE_APP_ID,
            "args": { "path": "img/logo.png", "contentType": "image/png" } }),
    )
    .await;
    assert_eq!(data_of(status, &body)["url"], "https://bucket.test/put?sig");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "files_purge", "workspacePath": "/nowhere",
            "args": { "confirm": true } }),
    )
    .await;
    assert_eq!(error_of(status, &body, 2)["code"], "explicit_app_required");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "files_purge", "appId": LIVE_APP_ID, "args": {} }),
    )
    .await;
    assert_eq!(error_of(status, &body, 2)["code"], "confirmation_required");

    let (status, body) = app_ops(
        &app,
        serde_json::json!({ "action": "files_purge", "appId": LIVE_APP_ID, "args": { "confirm": true } }),
    )
    .await;
    assert_eq!(data_of(status, &body)["deleted"], 7);
}

/// `amuxd app access` / `gate`: grants by name, the org grant as visibility,
/// single-rule edits, and the platform's refusal as exit 4.
#[tokio::test]
async fn app_ops_access_and_gate() {
    let backend = backend::mock::MockBackend::new();
    backend.state().cloud_base_url = Some(fake_cloud().await);
    let (app, _dir) = test_app_inner(Some(Arc::new(backend))).await;
    let call = |action: &str, app_id: &str, args: Value| serde_json::json!({ "action": action, "appId": app_id, "args": args });

    let (status, body) = app_ops(&app, call("access_ls", LIVE_APP_ID, Value::Null)).await;
    let ls = data_of(status, &body);
    assert_eq!(ls["creator"]["name"], "Owner");
    assert_eq!(ls["grants"][0]["source"], "direct");
    assert_eq!(ls["org"], Value::Null);
    let members: Vec<&str> = ls["candidates"]["members"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        members,
        vec!["王芳"],
        "neither the creator nor a grantee is a candidate"
    );
    assert_eq!(ls["candidates"]["agents"][0]["owner"]["name"], "王芳");

    let (status, body) = app_ops(
        &app,
        call(
            "access_grant",
            LIVE_APP_ID,
            serde_json::json!({ "who": "王芳", "level": "write" }),
        ),
    )
    .await;
    let grant = data_of(status, &body);
    assert_eq!(grant["grant"]["actor_id"], "m-wang");
    assert_eq!(grant["grant"]["level"], "write");

    let (status, body) = app_ops(
        &app,
        call(
            "access_grant",
            DRAFT_APP_ID,
            serde_json::json!({ "who": "王芳", "level": "admin" }),
        ),
    )
    .await;
    assert_eq!(
        error_of(status, &body, 4)["code"],
        "inherited_access_not_allowed"
    );

    let (status, body) = app_ops(
        &app,
        call(
            "access_grant",
            LIVE_APP_ID,
            serde_json::json!({ "org": true, "level": "read" }),
        ),
    )
    .await;
    assert_eq!(data_of(status, &body)["org"], "read");

    let (status, body) = app_ops(
        &app,
        call(
            "access_grant",
            LIVE_APP_ID,
            serde_json::json!({ "org": true, "level": "write" }),
        ),
    )
    .await;
    assert_eq!(error_of(status, &body, 2)["code"], "org_level_unsupported");

    let (status, body) = app_ops(
        &app,
        call(
            "gate_rule_add",
            LIVE_APP_ID,
            serde_json::json!({ "path": "/admin", "auth": "required", "audience": "org" }),
        ),
    )
    .await;
    let gate = data_of(status, &body);
    assert_eq!(gate["gate"]["rules"].as_array().unwrap().len(), 2);
    assert_eq!(gate["gate"]["rules"][1]["path"], "/admin");

    let (status, body) = app_ops(
        &app,
        call(
            "gate_rule_rm",
            LIVE_APP_ID,
            serde_json::json!({ "path": "/nope" }),
        ),
    )
    .await;
    let e = error_of(status, &body, 5);
    assert_eq!(e["code"], "no_such_rule");
    assert_eq!(e["next"], "amuxd app gate show", "a command, not Markdown");

    let (status, body) = app_ops(&app, call("gate_set", LIVE_APP_ID, serde_json::json!({}))).await;
    assert_eq!(error_of(status, &body, 2)["code"], "nothing_to_set");
}
