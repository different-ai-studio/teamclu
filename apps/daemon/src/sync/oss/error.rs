//! SyncError — the unified error type for oss_sync.

use serde::{Deserialize, Serialize};

/// Which ceiling FC refused: live bytes, or the live file count.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QuotaKind {
    Bytes,
    Files,
}

impl std::fmt::Display for QuotaKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Bytes => "bytes",
            Self::Files => "files",
        })
    }
}

/// Team sync ceiling reported by FC (`code: "QuotaExceeded"`).
///
/// `used` and `limit` are missing when an older server sent only the sentence.
/// For bytes, `used` is the live-file sum (not historical blobs).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaExceeded {
    pub kind: QuotaKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
}

impl std::fmt::Display for QuotaExceeded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match (self.used, self.limit) {
            (Some(used), Some(limit)) => {
                write!(f, "quota exceeded ({}, {used} of {limit})", self.kind)
            }
            _ => write!(f, "quota exceeded ({})", self.kind),
        }
    }
}

impl QuotaExceeded {
    /// Read a FC error object. `None` when this is not a quota refusal.
    ///
    /// Deployed servers send `code` plus a sentence (`kind` only on the byte
    /// ceiling). Newer ones also send `kind`, `used` and `limit`. Both shapes
    /// have to parse: a client that only understands the new fields stays
    /// silent against the servers already in production.
    pub fn from_fc_body(body: &serde_json::Value) -> Option<Self> {
        if body.get("code").and_then(|c| c.as_str()) != Some("QuotaExceeded") {
            return None;
        }
        let message = body.get("error").and_then(|e| e.as_str()).unwrap_or("");
        let kind = match body.get("kind").and_then(|k| k.as_str()) {
            Some("files") => QuotaKind::Files,
            Some("bytes") => QuotaKind::Bytes,
            _ if message.contains("file limit") => QuotaKind::Files,
            // A QuotaExceeded body with no kind is the byte ceiling. The file
            // ceiling's sentence says "file limit", which the arm above catches
            // on servers that omit `kind`.
            _ => QuotaKind::Bytes,
        };
        let (parsed_used, parsed_limit) = parse_quota_numbers(message, kind);
        Some(Self {
            kind,
            used: json_u64(body, "used").or(parsed_used),
            limit: json_u64(body, "limit").or(parsed_limit),
        })
    }
}

fn json_u64(body: &serde_json::Value, key: &str) -> Option<u64> {
    let n = body.get(key)?;
    n.as_u64().or_else(|| {
        let f = n.as_f64()?;
        (f.is_finite() && f >= 0.0).then_some(f as u64)
    })
}

/// `byte limit (SUM + SIZE of LIMIT)` and `file limit (COUNT of LIMIT)`.
fn parse_quota_numbers(message: &str, kind: QuotaKind) -> (Option<u64>, Option<u64>) {
    match kind {
        QuotaKind::Bytes => {
            let Some(rest) = message.split("byte limit (").nth(1) else {
                return (None, None);
            };
            let used = rest.split(" + ").next().and_then(|s| s.trim().parse().ok());
            let limit = rest
                .split(" of ")
                .nth(1)
                .and_then(|s| s.split(')').next())
                .and_then(|s| s.trim().parse().ok());
            (used, limit)
        }
        QuotaKind::Files => {
            let Some(rest) = message.split("file limit (").nth(1) else {
                return (None, None);
            };
            let used = rest
                .split(" of ")
                .next()
                .and_then(|s| s.trim().parse().ok());
            let limit = rest
                .split(" of ")
                .nth(1)
                .and_then(|s| s.split(')').next())
                .and_then(|s| s.trim().parse().ok());
            (used, limit)
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error(
        "conflict: remote_version={remote_version:?}, remote_cipher_hash={remote_cipher_hash:?}"
    )]
    Conflict {
        remote_version: Option<i32>,
        remote_cipher_hash: Option<String>,
    },

    #[error("auth: {0}")]
    Auth(String),

    /// The server refuses this PATH for this caller — a knowledge directory the
    /// team has restricted (`code: "PathForbidden"`).
    ///
    /// Distinct from [`SyncError::Auth`] on purpose. An auth failure is about
    /// the caller and clears when they re-authenticate, so retrying is right.
    /// This one is about the path and will not change until an admin grants
    /// access, so retrying it every tick would burn a request forever and hold
    /// the file dirty. See `docs/specs/2026-08-31-knowledge-path-acl-design.md`.
    #[error("path forbidden: {0}")]
    PathForbidden(String),

    /// The caller can read this path. The server will not distribute a change.
    ///
    /// Not a retry. The manifest also lists the prefix so the next tick does
    /// not enqueue the change at all. `path_prefix` is the directory to hold;
    /// when the server omits it, the path itself is held.
    #[error("write denied: {message}")]
    WriteDenied {
        message: String,
        path_prefix: Option<String>,
    },

    #[error("session expired: {0}")]
    SessionExpired(String),

    #[error("invalid path: {0}")]
    InvalidPath(String),

    /// The team is at its storage or file-count ceiling (`code: "QuotaExceeded"`).
    ///
    /// Not an invalid path. A 422 used to mean "this path is rejected", so every
    /// pending file was logged and retried on its own. A quota answer is one
    /// fact about the team: it will not change until files are removed or the
    /// limit is raised, and it is not transient.
    #[error("{0}")]
    QuotaExceeded(QuotaExceeded),

    #[error("network: {0}")]
    Network(String),

    #[error("hash mismatch: expected {expected}, got {actual}")]
    HashMismatch { expected: String, actual: String },

    #[error("state: {0}")]
    State(String),

    #[error("crypto: {0}")]
    Crypto(String),

    #[error("io: {0}")]
    Io(String),

    #[error("internal: {0}")]
    Internal(String),

    /// FC has no such row (HTTP 404 on a non-batch endpoint). For a version
    /// listing that is not an error at all — a document the cloud has never
    /// seen simply has no versions — so callers get to decide.
    #[error("not found: {0}")]
    NotFound(String),

    /// The FC instance does not implement a batch endpoint (HTTP 404). Signals the
    /// engine to fall back to the per-file path. See engine.rs batch fallback.
    #[error("batch endpoint unsupported (404)")]
    BatchUnsupported,
}

impl From<crate::sync::oss::path_validator::PathValidationError> for SyncError {
    fn from(e: crate::sync::oss::path_validator::PathValidationError) -> Self {
        SyncError::InvalidPath(e.0)
    }
}

impl From<std::io::Error> for SyncError {
    fn from(e: std::io::Error) -> Self {
        SyncError::Io(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn not_found_reads_as_absence_not_failure() {
        // The message a caller logs when it does treat it as an error.
        assert_eq!(
            SyncError::NotFound("file not found".into()).to_string(),
            "not found: file not found"
        );
    }

    use super::*;
    use crate::sync::oss::path_validator::PathValidationError;

    #[test]
    fn from_path_validation_error() {
        let pve = PathValidationError("bad path".to_string());
        let err = SyncError::from(pve);
        assert!(matches!(err, SyncError::InvalidPath(msg) if msg == "bad path"));
    }

    #[test]
    fn from_io_error() {
        let io_err = std::io::Error::new(std::io::ErrorKind::NotFound, "file missing");
        let err = SyncError::from(io_err);
        assert!(matches!(err, SyncError::Io(msg) if msg.contains("file missing")));
    }

    #[test]
    fn error_display_conflict() {
        let err = SyncError::Conflict {
            remote_version: Some(3),
            remote_cipher_hash: Some("abc".to_string()),
        };
        let s = err.to_string();
        assert!(s.contains("conflict"));
        assert!(s.contains("3"));
    }

    #[test]
    fn error_display_hash_mismatch() {
        let err = SyncError::HashMismatch {
            expected: "aaa".to_string(),
            actual: "bbb".to_string(),
        };
        let s = err.to_string();
        assert!(s.contains("aaa"));
        assert!(s.contains("bbb"));
    }

    #[test]
    fn error_display_batch_unsupported() {
        let s = SyncError::BatchUnsupported.to_string();
        assert!(s.contains("404"));
    }

    /// The sentence Belayo already returns. No `kind`/`used`/`limit` fields.
    /// A size of 5030 must not be read as HTTP 503 — that substring is why one
    /// of these used to be retried as a transient network error.
    #[test]
    fn byte_quota_sentence_parses_without_structured_fields() {
        let body = serde_json::json!({
            "error": "team is at its byte limit (2147485553 + 5030 of 2147483648); remove files or raise SYNC_MAX_BYTES_PER_TEAM",
            "code": "QuotaExceeded",
            "kind": "bytes",
        });
        let q = QuotaExceeded::from_fc_body(&body).unwrap();
        assert_eq!(q.kind, QuotaKind::Bytes);
        assert_eq!(q.used, Some(2_147_485_553));
        assert_eq!(q.limit, Some(2_147_483_648));
        let err = SyncError::QuotaExceeded(q);
        let text = err.to_string();
        assert!(text.contains("bytes"));
        assert!(!text.contains("503"), "{text}");
    }

    #[test]
    fn file_quota_sentence_is_not_a_byte_ceiling() {
        let body = serde_json::json!({
            "error": "team is at its file limit (50000 of 50000); remove files or raise SYNC_MAX_FILES_PER_TEAM",
            "code": "QuotaExceeded",
        });
        let q = QuotaExceeded::from_fc_body(&body).unwrap();
        assert_eq!(q.kind, QuotaKind::Files);
        assert_eq!(q.used, Some(50_000));
        assert_eq!(q.limit, Some(50_000));
    }

    #[test]
    fn structured_quota_fields_win_over_the_sentence() {
        let body = serde_json::json!({
            "error": "team is at its byte limit (1 + 2 of 3); remove files or raise SYNC_MAX_BYTES_PER_TEAM",
            "code": "QuotaExceeded",
            "kind": "bytes",
            "used": 9,
            "limit": 10,
        });
        let q = QuotaExceeded::from_fc_body(&body).unwrap();
        assert_eq!(q.used, Some(9));
        assert_eq!(q.limit, Some(10));
    }

    #[test]
    fn a_plain_422_is_not_a_quota_error() {
        let body =
            serde_json::json!({ "error": "path escapes the sync root", "code": "InvalidPath" });
        assert!(QuotaExceeded::from_fc_body(&body).is_none());
    }
}
