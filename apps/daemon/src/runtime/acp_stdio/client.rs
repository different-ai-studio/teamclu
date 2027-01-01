//! Bidirectional JSON-RPC 2.0 client over stdio for ACP v1 child processes.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::ChildStdin;
use tokio::sync::{oneshot, Mutex as AsyncMutex};

/// Timeout for control RPCs (`initialize`, `session/new`, `session/load`,
/// `session/set_model`, `session/close`). `agy acp` cold `session/new` takes
/// ~9s on Windows, so 60s leaves comfortable headroom without hanging forever.
pub const CONTROL_RPC_TIMEOUT: Duration = Duration::from_secs(60);

pub struct AcpRpcClient {
    stdin: AsyncMutex<ChildStdin>,
    next_id: AtomicU64,
    pending: parking_lot::Mutex<HashMap<String, oneshot::Sender<Result<serde_json::Value, String>>>>,
}

impl AcpRpcClient {
    pub fn new(stdin: ChildStdin) -> Arc<Self> {
        Arc::new(Self {
            stdin: AsyncMutex::new(stdin),
            next_id: AtomicU64::new(1),
            pending: parking_lot::Mutex::new(HashMap::new()),
        })
    }

    /// Send a JSON-RPC request and wait up to `timeout` for its response.
    pub async fn request_with_timeout(
        &self,
        method: &str,
        params: serde_json::Value,
        timeout: Option<Duration>,
    ) -> Result<serde_json::Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let id_key = id.to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(id_key.clone(), tx);

        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(err) = self.write_line(&payload).await {
            self.pending.lock().remove(&id_key);
            return Err(format!("acp {method} write failed: {err}"));
        }

        match timeout {
            Some(dur) => match tokio::time::timeout(dur, rx).await {
                Ok(Ok(res)) => res,
                Ok(Err(_)) => Err(format!("acp {method} failed: process exited before responding")),
                Err(_) => {
                    self.pending.lock().remove(&id_key);
                    Err(format!("acp {method} timed out after {}s", dur.as_secs()))
                }
            },
            None => match rx.await {
                Ok(res) => res,
                Err(_) => Err(format!("acp {method} failed: process exited before responding")),
            },
        }
    }

    /// Control RPC with default 60s timeout.
    pub async fn request(
        &self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        self.request_with_timeout(method, params, Some(CONTROL_RPC_TIMEOUT))
            .await
    }

    /// Long-running RPC without a short control timeout (used for `session/prompt`).
    pub async fn request_unbounded(
        &self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        self.request_with_timeout(method, params, None).await
    }

    /// Send a JSON-RPC notification (no `id`, no response expected).
    pub async fn notify(&self, method: &str, params: serde_json::Value) -> Result<(), String> {
        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.write_line(&payload)
            .await
            .map_err(|e| format!("acp notify {method} failed: {e}"))
    }

    /// Answer a server → client JSON-RPC request with a `result` object.
    pub async fn respond_result(
        &self,
        id: serde_json::Value,
        result: serde_json::Value,
    ) -> Result<(), String> {
        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        });
        self.write_line(&payload)
            .await
            .map_err(|e| format!("acp reply failed: {e}"))
    }

    /// Answer a server → client JSON-RPC request with a JSON-RPC error.
    pub async fn respond_error(
        &self,
        id: serde_json::Value,
        code: i64,
        message: &str,
    ) -> Result<(), String> {
        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": code,
                "message": message,
            }
        });
        self.write_line(&payload)
            .await
            .map_err(|e| format!("acp error reply failed: {e}"))
    }

    /// Resolve a pending outbound request from an incoming stdout JSON-RPC response.
    pub fn resolve_response(&self, msg: &serde_json::Value) -> bool {
        let Some(id_val) = msg.get("id") else {
            return false;
        };
        let key = id_key(id_val);
        let Some(tx) = self.pending.lock().remove(&key) else {
            return false;
        };
        if let Some(err) = msg.get("error") {
            let code = err.get("code").and_then(|v| v.as_i64()).unwrap_or(-1);
            let message = err
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown ACP error");
            let data = err
                .get("data")
                .map(|d| format!(" ({d})"))
                .unwrap_or_default();
            let _ = tx.send(Err(format!("ACP error {code}: {message}{data}")));
        } else {
            let result = msg
                .get("result")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            let _ = tx.send(Ok(result));
        }
        true
    }

    /// Fail every in-flight RPC when the child stdout hits EOF.
    pub fn fail_all(&self, reason: &str) {
        let pending: Vec<_> = self.pending.lock().drain().collect();
        for (_, tx) in pending {
            let _ = tx.send(Err(reason.to_string()));
        }
    }

    async fn write_line(&self, value: &serde_json::Value) -> std::io::Result<()> {
        let mut line = serde_json::to_string(value)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await
    }
}

fn id_key(id: &serde_json::Value) -> String {
    match id {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}
