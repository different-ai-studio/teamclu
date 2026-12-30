//! A small loopback client for the running daemon's HTTP API, for CLI
//! commands that act through it (`manage`, `app`).
//!
//! Cloud credentials stay owned by that process; this side only reads the
//! root token from `amuxd.http.token` (0600, so being able to read it is the
//! authorization) and trades it for a short-lived session token.

use serde::de::DeserializeOwned;

use crate::config::DaemonConfig;

pub(crate) struct LocalDaemonClient {
    client: reqwest::Client,
    base: String,
    session_token: String,
}

impl LocalDaemonClient {
    /// Connect with `workspace:read` + `workspace:write`. `label` names the
    /// session token in `GET /v1/auth/tokens`.
    pub(crate) async fn connect(label: &str) -> anyhow::Result<Self> {
        Self::connect_with_scopes(label, &["workspace:read", "workspace:write"]).await
    }

    /// Connect with an explicit scope list. `admin` is required for
    /// `/v1/mqtt/recover` and `/v1/config/reload`.
    pub(crate) async fn connect_with_scopes(label: &str, scopes: &[&str]) -> anyhow::Result<Self> {
        let port_path = DaemonConfig::http_port_path();
        let token_path = DaemonConfig::http_token_path();
        let port = std::fs::read_to_string(&port_path)
            .map_err(|e| {
                anyhow::anyhow!("read {} ({e}). Is the daemon running?", port_path.display())
            })?
            .trim()
            .to_string();
        let root_token = std::fs::read_to_string(&token_path)
            .map_err(|e| anyhow::anyhow!("read {} ({e})", token_path.display()))?
            .trim()
            .to_string();
        if port.is_empty() || root_token.is_empty() {
            anyhow::bail!("daemon HTTP control files are empty; restart amuxd");
        }

        // No overall timeout: a deploy waits on the daemon's own build bounds
        // (up to ~50 minutes for a container), and a shorter client timeout
        // would report a build that went on to succeed as a failure.
        let client = reqwest::Client::new();
        let base = format!("http://127.0.0.1:{port}");
        let exchange: serde_json::Value = client
            .post(format!("{base}/v1/auth/exchange"))
            .bearer_auth(&root_token)
            .json(&serde_json::json!({
                "scopes": scopes,
                "ttl_seconds": 300,
                "label": label,
            }))
            .send()
            .await
            .map_err(|e| anyhow::anyhow!("connect to running daemon: {e}"))?
            .error_for_status()
            .map_err(|e| anyhow::anyhow!("authenticate to running daemon: {e}"))?
            .json()
            .await?;
        let session_token = exchange["token"]
            .as_str()
            .filter(|token| !token.is_empty())
            .ok_or_else(|| anyhow::anyhow!("daemon auth response missing token"))?
            .to_string();

        Ok(Self {
            client,
            base,
            session_token,
        })
    }

    /// One request. A non-2xx comes back as `Err((status, detail))`, the
    /// `detail` of the daemon's problem body when it sent one.
    pub(crate) async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> anyhow::Result<Result<serde_json::Value, (u16, String)>> {
        let mut request = self
            .client
            .request(method, format!("{}{}", self.base, path))
            .bearer_auth(&self.session_token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request
            .send()
            .await
            .map_err(|e| anyhow::anyhow!("daemon request {path}: {e}"))?;
        let status = response.status();
        let bytes = response.bytes().await?;
        if !status.is_success() {
            let detail = serde_json::from_slice::<serde_json::Value>(&bytes)
                .ok()
                .and_then(|body| body["detail"].as_str().map(str::to_owned))
                .unwrap_or_else(|| String::from_utf8_lossy(&bytes).into_owned());
            return Ok(Err((status.as_u16(), detail)));
        }
        if bytes.is_empty() {
            return Ok(Ok(serde_json::Value::Null));
        }
        serde_json::from_slice(&bytes)
            .map(Ok)
            .map_err(|e| anyhow::anyhow!("decode daemon response {path}: {e}"))
    }

    /// The running daemon's version, from `GET /v1/info`; `None` when it
    /// does not say. Not this binary's version: replacing the binary on disk
    /// leaves the running process on the old one until it restarts.
    pub(crate) async fn running_version(&self) -> Option<String> {
        match self.send(reqwest::Method::GET, "/v1/info", None).await {
            Ok(Ok(info)) => info["version"].as_str().map(str::to_owned),
            _ => None,
        }
    }

    /// Unauthenticated GET of a loopback route (`/v1/healthz`, `/v1/info`).
    /// These two need no session token.
    pub(crate) async fn get_unauthenticated(path: &str) -> anyhow::Result<serde_json::Value> {
        let port_path = DaemonConfig::http_port_path();
        let port = std::fs::read_to_string(&port_path)
            .map_err(|e| {
                anyhow::anyhow!("read {} ({e}). Is the daemon running?", port_path.display())
            })?
            .trim()
            .to_string();
        if port.is_empty() {
            anyhow::bail!("daemon HTTP port file is empty; restart amuxd");
        }
        let client = reqwest::Client::new();
        let response = client
            .get(format!("http://127.0.0.1:{port}{path}"))
            .send()
            .await
            .map_err(|e| anyhow::anyhow!("connect to running daemon: {e}"))?;
        let status = response.status();
        let bytes = response.bytes().await?;
        if !status.is_success() {
            anyhow::bail!(
                "daemon request {path} returned {}: {}",
                status.as_u16(),
                String::from_utf8_lossy(&bytes)
            );
        }
        serde_json::from_slice(&bytes)
            .map_err(|e| anyhow::anyhow!("decode daemon response {path}: {e}"))
    }

    /// `POST /v1/app-ops`. On unix over the runtime-context socket, where the
    /// daemon knows which process is calling and the deploy class is
    /// accepted (spec 2026-11-29 §4.7); over TCP where there is no socket.
    pub(crate) async fn app_ops(
        &self,
        body: serde_json::Value,
    ) -> anyhow::Result<Result<serde_json::Value, (u16, String)>> {
        #[cfg(unix)]
        {
            let socket = runtime_socket();
            if socket.exists() {
                return post_over_socket(&socket, "/v1/app-ops", &body).await;
            }
        }
        self.send(reqwest::Method::POST, "/v1/app-ops", Some(body))
            .await
    }

    pub(crate) async fn json<T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> anyhow::Result<T> {
        match self.send(method, path, body).await? {
            Ok(value) => serde_json::from_value(value)
                .map_err(|e| anyhow::anyhow!("decode daemon response {path}: {e}")),
            Err((status, detail)) => {
                anyhow::bail!("daemon request {path} returned {status}: {detail}")
            }
        }
    }
}

#[cfg(unix)]
pub(super) fn runtime_socket() -> std::path::PathBuf {
    std::env::var(teamclu_runtime_env::TEAMCLU_RUNTIME_CONTEXT_SOCK_ENV)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(DaemonConfig::runtime_context_sock_path)
}

/// One `POST` over a unix socket, HTTP/1.1 with `Connection: close`: the
/// daemon's socket server is plain hyper http1, and an app operation is one
/// request and one JSON answer.
#[cfg(unix)]
pub(super) async fn post_over_socket(
    socket: &std::path::Path,
    path: &str,
    body: &serde_json::Value,
) -> anyhow::Result<Result<serde_json::Value, (u16, String)>> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let payload = serde_json::to_vec(body)?;
    let mut stream = tokio::net::UnixStream::connect(socket)
        .await
        .map_err(|e| anyhow::anyhow!("connect to running daemon at {}: {e}", socket.display()))?;
    let head = format!(
        "POST {path} HTTP/1.1\r\nHost: amuxd\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(&payload).await?;
    stream.flush().await?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await?;
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| anyhow::anyhow!("daemon request {path}: malformed answer"))?;
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut bytes = raw[split + 4..].to_vec();
    let status: u16 = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if head.lines().any(|l| {
        l.to_ascii_lowercase().starts_with("transfer-encoding:")
            && l.to_ascii_lowercase().contains("chunked")
    }) {
        bytes = dechunk(&bytes);
    }
    if !(200..300).contains(&status) {
        let detail = serde_json::from_slice::<serde_json::Value>(&bytes)
            .ok()
            .and_then(|b| b["detail"].as_str().map(str::to_owned))
            .unwrap_or_else(|| String::from_utf8_lossy(&bytes).into_owned());
        return Ok(Err((status, detail)));
    }
    if bytes.is_empty() {
        return Ok(Ok(serde_json::Value::Null));
    }
    serde_json::from_slice(&bytes)
        .map(Ok)
        .map_err(|e| anyhow::anyhow!("decode daemon response {path}: {e}"))
}

/// A chunked body, joined.
#[cfg(unix)]
fn dechunk(mut rest: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let Some(eol) = rest.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_line = String::from_utf8_lossy(&rest[..eol]);
        let size = usize::from_str_radix(size_line.split(';').next().unwrap_or("").trim(), 16)
            .unwrap_or(0);
        rest = &rest[eol + 2..];
        if size == 0 || rest.len() < size {
            break;
        }
        out.extend_from_slice(&rest[..size]);
        rest = rest.get(size + 2..).unwrap_or(&[]);
    }
    out
}

#[cfg(all(test, unix))]
mod socket_tests {
    use super::dechunk;

    #[test]
    fn a_chunked_body_is_joined() {
        assert_eq!(
            dechunk(b"4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n"),
            b"{\"a\":1}"
        );
    }
}
