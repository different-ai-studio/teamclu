//! The cloud-token socket: `/internal/runtime-context/cloud-token` served on
//! a Unix domain socket, where the kernel tells us who is calling.
//!
//! The TCP runtime-context routes authenticate a host by the bearer token
//! amuxd put in its environment. For the cloud token that is not a boundary
//! against other processes of the same OS user: the token has to be in the
//! environment of the host's children for skills to use it, and every
//! same-user process can read another's environment (`sysctl KERN_PROCARGS2`
//! on macOS, `/proc/<pid>/environ` on Linux). A Unix socket gives us the
//! peer's pid instead (`LOCAL_PEERPID` / `SO_PEERCRED`), and
//! `runtime::proc_tree` walks its ancestry to a host this daemon spawned.
//! Nothing the caller presents is trusted; only what the kernel says about it.
//!
//! Windows has no equivalent here and keeps the TCP bearer route.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use axum::{routing::post, Extension, Router};
use hyper::server::conn::http1;
use hyper_util::rt::TokioIo;
use hyper_util::service::TowerToHyperService;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use super::state::HttpState;

/// What the kernel reports about the process on the other end of a
/// connection. `None` fields mean the lookup failed, which the handler treats
/// as "not a host".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnixPeer {
    pub pid: Option<u32>,
    pub uid: Option<u32>,
}

impl UnixPeer {
    pub(crate) fn from_stream(stream: &UnixStream) -> Self {
        match stream.peer_cred() {
            Ok(cred) => Self {
                pid: cred.pid().and_then(|p| u32::try_from(p).ok()),
                uid: Some(cred.uid()),
            },
            Err(_) => Self {
                pid: None,
                uid: None,
            },
        }
    }

    /// The process this daemon runs as. A socket file at 0600 already keeps
    /// other users out; this is the check that does not depend on the file.
    pub(crate) fn is_same_user(&self) -> bool {
        // SAFETY: getuid has no preconditions.
        self.uid == Some(unsafe { libc::getuid() })
    }
}

pub(crate) fn router(state: HttpState) -> Router {
    Router::new()
        .route(
            "/internal/runtime-context/cloud-token",
            post(super::runtime_context::cloud_token_unix)
                .get(super::runtime_context::cloud_token_unix),
        )
        // `amuxd app` over the socket, so the deploy class knows its caller
        // (docs/specs/2026-11-29-app-agent-session-design.md §4.7).
        .route("/v1/app-ops", post(super::app_ops::app_ops_unix))
        .route(
            "/v1/promotion-session/verify",
            post(super::promotion_session::verify),
        )
        .route(
            "/v1/promotion-session/execute",
            post(super::promotion_session::execute),
        )
        .with_state(state)
}

/// Bind the socket at `path`, replacing a stale file from an earlier crash.
/// The file ends up 0600: connecting needs write permission on it.
pub(crate) fn bind(path: &Path) -> std::io::Result<UnixListener> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

/// Serve the cloud-token route on `listener` until the returned sender fires.
/// Each connection gets the router with its [`UnixPeer`] attached as an
/// extension, so the handler sees the kernel's view of that caller and no
/// other. The socket file is removed on shutdown.
pub(crate) fn spawn(
    listener: UnixListener,
    path: PathBuf,
    state: HttpState,
) -> (JoinHandle<()>, oneshot::Sender<()>) {
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let app = router(state);
    let join = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let (stream, _) = match accepted {
                        Ok(accepted) => accepted,
                        Err(e) => {
                            tracing::warn!(error = %e, "runtime-context socket accept failed");
                            continue;
                        }
                    };
                    let peer = UnixPeer::from_stream(&stream);
                    let service = TowerToHyperService::new(app.clone().layer(Extension(peer)));
                    tokio::spawn(async move {
                        if let Err(e) = http1::Builder::new()
                            .serve_connection(TokioIo::new(stream), service)
                            .await
                        {
                            tracing::debug!(error = %e, "runtime-context socket connection ended with error");
                        }
                    });
                }
            }
        }
        let _ = std::fs::remove_file(&path);
    });
    (join, shutdown_tx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use crate::runtime::context_registry::HostProcess;
    use crate::runtime::context_service::RuntimeContextService;
    use crate::runtime::proc_tree::process_info;

    fn state_with(service: Arc<RuntimeContextService>, dir: &Path) -> HttpState {
        use crate::config::HttpConfig;
        use crate::http::server::metadata;
        use crate::http::tokens;

        let backend: Arc<dyn crate::backend::Backend> = Arc::new(
            crate::backend::mock::MockBackend::with_identity("team-1", "actor-1"),
        );
        HttpState::new(
            HttpConfig {
                bind: "127.0.0.1:0".into(),
                token_file: Some(dir.join("token")),
                ..Default::default()
            },
            tokens::TokenStore::load_or_init(&dir.join("token")).unwrap(),
            metadata("actor".into(), "test"),
            crate::http::runtime_adapter::StubRuntimeAdapter::new(8),
            None,
            None,
            crate::sync::dispatch::SyncDispatcher::new(
                crate::sync::secret_store::SecretStore::new(),
                None,
            ),
            None,
        )
        .with_runtime_context(service)
        .with_backend(Some(backend))
    }

    /// A short socket path: `sun_path` is 104 bytes on macOS and a tempdir
    /// under `/var/folders` is already most of that.
    fn short_socket_path(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("amuxd-rtctx-{}-{tag}.sock", std::process::id()))
    }

    async fn request(path: &Path, accept: &str) -> (u16, String) {
        let mut stream = UnixStream::connect(path).await.expect("connect");
        let req = format!(
            "POST /internal/runtime-context/cloud-token HTTP/1.1\r\nHost: amuxd\r\nAccept: {accept}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.unwrap();
        let text = String::from_utf8_lossy(&raw).into_owned();
        let status: u16 = text
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .expect("status line");
        let body = text
            .split_once("\r\n\r\n")
            .map(|(_, b)| b.to_string())
            .unwrap_or_default();
        (status, body)
    }

    async fn app_ops(path: &Path, body: &str) -> (u16, serde_json::Value) {
        let mut stream = UnixStream::connect(path).await.expect("connect");
        let req = format!(
            "POST /v1/app-ops HTTP/1.1\r\nHost: amuxd\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.unwrap();
        let text = String::from_utf8_lossy(&raw).into_owned();
        let status: u16 = text
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .expect("status line");
        let body = text.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
        (
            status,
            serde_json::from_str(body).unwrap_or(serde_json::Value::Null),
        )
    }

    #[tokio::test]
    async fn promotion_session_is_admin_installed_but_only_used_by_its_live_process() {
        use crate::proto::amux::AgentType::Pi;
        use serde_json::json;
        use wiremock::{
            matchers::{body_json, header, method, path as exact_path},
            Mock, MockServer, ResponseTemplate,
        };
        let service = Arc::new(RuntimeContextService::new());
        let dir = tempfile::tempdir().unwrap();
        let mut state = state_with(service.clone(), dir.path());
        let cloud = MockServer::start().await;
        let backend = Arc::new(crate::backend::mock::MockBackend::with_identity(
            "team", "actor",
        ));
        backend.state().cloud_base_url = Some(cloud.uri());
        state.backend = Some(backend);
        let device = state.meta.device_id.clone();
        let mint = |scope: &str| {
            state
                .tokens
                .mint(vec![scope.into()], std::time::Duration::from_secs(60), None)
                .0
        };
        let admin = mint("admin");
        let reader = mint("workspace:read");
        let path = short_socket_path("c2");
        let (join, shutdown) = spawn(bind(&path).unwrap(), path.clone(), state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!(
            "http://{}/v1/promotion-session",
            listener.local_addr().unwrap()
        );
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                crate::http::routes::build(state)
                    .into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap()
        });
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let local =
            |name: &str, token: &str| http.post(format!("{base}/{name}")).bearer_auth(token);
        let socket = reqwest::Client::builder()
            .no_proxy()
            .unix_socket(path)
            .build()
            .unwrap();
        let execute = || socket.post("http://localhost/v1/promotion-session/execute");
        assert_eq!(
            local("execute", &admin)
                .json(&json!({}))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        assert_eq!(
            execute().json(&json!({})).send().await.unwrap().status(),
            403
        );
        let verify = || socket.post("http://localhost/v1/promotion-session/verify");
        let session = json!({"sessionId":"s"});
        assert_eq!(
            local("resolve", &reader)
                .json(&session)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(
            local("verify", &admin)
                .json(&json!({}))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        assert_eq!(
            verify().json(&json!({})).send().await.unwrap().status(),
            403
        );
        let pid = std::process::id();
        service.register_host_process(
            Pi,
            "gen",
            HostProcess {
                pid,
                start_time: process_info(pid).unwrap().start_time,
            },
        );
        service.register_host_worktree(
            "gen",
            &format!(
                "/tmp/{}/app",
                crate::http::app_ops::main_session_worktree_dir_name()
            ),
        );
        service.register_attached_session(Pi, "gen", "p", "s", "r");
        assert_eq!(
            local("resolve", &admin)
                .json(&session)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        service.register_host_worktree("gen", "/tmp/work");
        let id =
            json!({"agentId":"actor","deviceId":device,"hostGenerationId":"gen","sessionId":"s"});
        assert_eq!(
            local("resolve", &admin)
                .json(&session)
                .send()
                .await
                .unwrap()
                .json::<serde_json::Value>()
                .await
                .unwrap(),
            id
        );
        let mut input = id.clone();
        let execution = uuid::Uuid::new_v4();
        let expiry = chrono::Utc::now().timestamp_millis() + 60000;
        input["executionId"] = json!(execution);
        input["grant"] = json!("secret-grant");
        let upstream = input.clone();
        let scope = [
            uuid::Uuid::new_v4(),
            uuid::Uuid::new_v4(),
            uuid::Uuid::new_v4(),
        ];
        for (key, value) in ["appId", "appEnvironmentId", "requestId"]
            .into_iter()
            .zip(scope)
        {
            input[key] = json!(value);
        }
        input["expiresAt"] = json!(expiry);
        let mut stale = input.clone();
        stale["hostGenerationId"] = json!("old");
        assert_eq!(
            local("install", &admin)
                .json(&stale)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        let installed = local("install", &admin).json(&input).send().await.unwrap();
        assert_eq!(installed.status(), 200);
        assert!(!installed.text().await.unwrap().contains("secret-grant"));
        let target = format!(
            "/v1/apps/{}/environments/{}/requests/{}/session/verify",
            scope[0], scope[1], scope[2]
        );
        let receipt = json!({"verified":true,"executionId":execution,"expiresAt":expiry});
        let mut reply = receipt.clone();
        reply["grant"] = json!("secret-grant");
        let mock = || {
            Mock::given(method("POST"))
                .and(exact_path(target.clone()))
                .and(header("authorization", "Bearer mock-token"))
                .and(body_json(upstream.clone()))
        };
        let mut wrong = receipt.clone();
        wrong["executionId"] = json!(uuid::Uuid::new_v4());
        for response in [
            ResponseTemplate::new(307).insert_header("location", "/unexpected"),
            ResponseTemplate::new(200).set_body_json(wrong),
            ResponseTemplate::new(200).set_body_json(reply),
        ] {
            mock()
                .respond_with(response)
                .up_to_n_times(1)
                .expect(1)
                .mount(&cloud)
                .await;
        }
        Mock::given(exact_path("/unexpected"))
            .respond_with(ResponseTemplate::new(200))
            .expect(0)
            .mount(&cloud)
            .await;
        assert!(verify()
            .json(&id)
            .send()
            .await
            .unwrap()
            .status()
            .is_client_error());
        assert_eq!(
            verify()
                .json(&json!({"requestId":scope[0]}))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        for _ in 0..2 {
            assert_eq!(
                verify().json(&json!({})).send().await.unwrap().status(),
                403
            );
        }
        assert_eq!(
            verify()
                .json(&json!({}))
                .send()
                .await
                .unwrap()
                .json::<serde_json::Value>()
                .await
                .unwrap(),
            receipt
        );
        assert_eq!(
            execute()
                .json(&json!({"executionId":execution}))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        for (status, data, expected) in [
            (503, json!({"message":"secret-grant"}), 503),
            (
                200,
                json!({"executionId":uuid::Uuid::new_v4(),"state":"released"}),
                503,
            ),
            (200, json!({"executionId":execution,"state":"invalid"}), 503),
            (
                200,
                json!({"executionId":execution,"state":"released","grant":"secret-grant"}),
                200,
            ),
        ] {
            Mock::given(method("POST"))
                .and(exact_path(target.replace("/verify", "/execute")))
                .and(header("authorization", "Bearer mock-token"))
                .and(body_json(upstream.clone()))
                .respond_with(ResponseTemplate::new(status).set_body_json(data))
                .up_to_n_times(1)
                .expect(1)
                .mount(&cloud)
                .await;
            let response = execute().json(&json!({})).send().await.unwrap();
            assert_eq!(response.status(), expected);
            let result = response.json::<serde_json::Value>().await.unwrap();
            assert!(!result.to_string().contains("secret-grant"));
            if expected == 200 {
                assert_eq!(result, json!({"executionId":execution,"state":"released"}));
            }
        }
        service.register_attached_session(Pi, "gen", "other", "s2", "r2");
        assert_eq!(
            execute().json(&json!({})).send().await.unwrap().status(),
            403
        );
        assert_eq!(
            verify()
                .json(&json!({"executionId":execution}))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        service.unregister_backend_session(Pi, "gen", "p");
        assert_eq!(
            execute().json(&json!({})).send().await.unwrap().status(),
            403
        );
        service.clear_generation(Pi, "gen");
        assert_eq!(
            verify().json(&json!({})).send().await.unwrap().status(),
            403
        );
        let _ = shutdown.send(());
        join.await.unwrap();
        server.abort();
    }

    /// Spec 2026-11-29 §4.7: a caller descended from the host of an app's
    /// main-session worktree may not deploy; one from any other host may
    /// get as far as the flow itself.
    #[tokio::test]
    async fn the_socket_refuses_deploying_from_a_main_session_worktree() {
        // The main folder's name follows the brand (`.teamclu-main` here).
        let _brand = crate::test_brand_env::BrandEnvGuard::set("teamclu");
        let service = Arc::new(RuntimeContextService::new());
        let dir = tempfile::tempdir().unwrap();
        let state = state_with(Arc::clone(&service), dir.path());
        let path = short_socket_path("appops");
        let listener = bind(&path).expect("bind");
        let (join, shutdown) = spawn(listener, path.clone(), state);

        let me = std::process::id();
        let start_time = process_info(me).expect("own start time").start_time;
        service.register_host_process(
            crate::proto::amux::AgentType::Pi,
            "pi-main",
            HostProcess {
                pid: me,
                start_time,
            },
        );
        service.register_host_worktree("pi-main", "/home/u/apps/.teamclu-main/ledger");

        let (status, out) = app_ops(&path, r#"{"action":"deploy","appId":"a1"}"#).await;
        assert_eq!(status, 200);
        assert_eq!(out["ok"], false);
        assert_eq!(out["error"]["code"], "main_session_cannot_deploy");
        assert_eq!(out["error"]["exit"], 4);

        // Reading from the main session is fine: it goes on to the flow.
        let (_, out) = app_ops(&path, r#"{"action":"agent_show","appId":"a1"}"#).await;
        assert_ne!(out["error"]["code"], "main_session_cannot_deploy");

        // The same caller from an ordinary worktree is not refused here.
        service.register_host_worktree("pi-main", "/home/u/apps/ledger");
        let (_, out) = app_ops(&path, r#"{"action":"deploy","appId":"a1"}"#).await;
        assert_ne!(out["error"]["code"], "main_session_cannot_deploy");

        let _ = shutdown.send(());
        let _ = join.await;
    }

    #[tokio::test]
    async fn over_the_socket_the_callers_own_tree_decides_not_any_token() {
        let service = Arc::new(RuntimeContextService::new());
        let dir = tempfile::tempdir().unwrap();
        let state = state_with(Arc::clone(&service), dir.path());
        let path = short_socket_path("tree");
        let listener = bind(&path).expect("bind");
        let (join, shutdown) = spawn(listener, path.clone(), state);

        // This test process is the "host": until it is registered, the
        // connection — which comes from this very process — is refused.
        let (status, body) = request(&path, "text/plain").await;
        assert_eq!(status, 401, "{body}");
        assert!(!body.contains("mock-token"));

        let me = std::process::id();
        let start_time = process_info(me).expect("own start time").start_time;
        service.register_host_process(
            crate::proto::amux::AgentType::Pi,
            "pi-gen-1",
            HostProcess {
                pid: me,
                start_time,
            },
        );
        let (status, body) = request(&path, "text/plain").await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body, "mock-token");

        let (status, body) = request(&path, "application/json").await;
        assert_eq!(status, 200, "{body}");
        let json: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(json["accessToken"], "mock-token");
        assert_eq!(json["teamId"], "team-1");

        // A registration with a start time the pid does not have (the pid
        // was re-used by something else) is no registration.
        service.clear_generation(crate::proto::amux::AgentType::Pi, "pi-gen-1");
        service.register_host_process(
            crate::proto::amux::AgentType::Pi,
            "pi-gen-2",
            HostProcess {
                pid: me,
                start_time: start_time.wrapping_add(1),
            },
        );
        let (status, body) = request(&path, "text/plain").await;
        assert_eq!(status, 401, "{body}");

        let _ = shutdown.send(());
        let _ = join.await;
        assert!(!path.exists(), "socket file removed on shutdown");
    }

    #[test]
    fn the_socket_file_is_private_to_this_user() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let _guard = rt.enter();
        let path = short_socket_path("mode");
        let _listener = bind(&path).expect("bind");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let _ = std::fs::remove_file(&path);
    }
}
