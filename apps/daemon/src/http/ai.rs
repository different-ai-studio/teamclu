//! Local AI proxy: `/v1/ai/teams/{team_id}/*path`.
//!
//! The agent runtime's `provider.team.baseURL` points here rather than straight
//! at a cloud gateway, so the runtime never holds a cloud credential: it
//! presents a daemon session token carrying `ai:invoke`, and the daemon swaps
//! that for the device's cloud access token on the way out.
//!
//! **Why the team id is in the path.** The runtime already has a per-team
//! `provider.team` entry, so it can say which team it is spending from. Letting
//! the daemon infer it instead would attribute a request to whichever team
//! happened to be current, which is a whole class of "charged the wrong team
//! after switching" bugs.
//!
//! **Why this forwards to two different upstreams.** The upstream is resolved
//! per team from the cloud (`workspace-config.llm.baseUrl`), which is exactly
//! the cutover lever: flipping one column moves one team from LiteLLM to the
//! new gateway, and flipping it back is the rollback. If this only ever spoke
//! to the new gateway there would be no way back.
//!
//! **Auth is not optional here.** `http.bind` may be `0.0.0.0`, so this route
//! can be exposed beyond loopback; "it's local" is not a security argument.

use std::pin::Pin;
use std::task::{Context, Poll};

use axum::body::Body;
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use futures_util::{Stream, TryStreamExt};

use super::auth::{require_scope, Principal};
use super::errors::HttpError;
use super::state::HttpState;

/// Session identity the pi extension puts on team-model calls. Read here and
/// never forwarded: the gateway treats other session headers as upstream
/// sticky-routing keys.
const BACKEND_SESSION_HEADER: &str = "x-teamclu-backend-session";
/// Billed credits on a non-stream completion. Stripped before the runtime sees it.
const CREDITS_HEADER: &str = "x-teamclu-credits";
const CREDITS_COMMENT_PREFIX: &str = "teamclu-credits";

/// Headers that must never be copied from the inbound request to the upstream:
/// hop-by-hop framing, plus the client's own credential (which we replace).
const STRIP_REQUEST_HEADERS: &[&str] = &[
    "authorization",
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "upgrade",
    "proxy-authorization",
    BACKEND_SESSION_HEADER,
];

/// Same idea on the way back: the upstream's framing headers describe its
/// connection, not ours.
const STRIP_RESPONSE_HEADERS: &[&str] = &[
    "connection",
    "content-length",
    "transfer-encoding",
    "upgrade",
    "keep-alive",
    CREDITS_HEADER,
];

/// Resolve where this team's AI traffic should go.
///
/// Returns the base URL the request path is appended to. `None` means the team
/// has no managed LLM configured (or the cloud has not answered yet), which is
/// a 404 rather than an error: nothing is broken, the feature is simply off.
async fn resolve_upstream(state: &HttpState, team_id: &str) -> Option<String> {
    use teamclu_runtime_env::ManagedLlmState;
    let resolver = state.managed_llm.as_ref()?;
    match resolver.resolve(team_id).await {
        ManagedLlmState::Enabled(provider) => {
            let base = provider.base_url.trim_end_matches('/').to_string();
            (!base.is_empty()).then_some(base)
        }
        ManagedLlmState::Disabled | ManagedLlmState::Unknown => None,
    }
}

/// `ANY /v1/ai/teams/{team_id}/{*path}`
pub async fn proxy(
    principal: Principal,
    State(state): State<HttpState>,
    Path((team_id, path)): Path<(String, String)>,
    req: Request,
) -> Result<Response, HttpError> {
    require_scope(&principal, "ai:invoke")?;

    let Some(base) = resolve_upstream(&state, &team_id).await else {
        return Err(HttpError::not_found(format!(
            "no managed LLM configured for team {team_id}"
        )));
    };
    let Some(backend) = state.backend.as_ref() else {
        return Err(HttpError::runtime_unavailable(
            "cloud backend not configured",
        ));
    };
    let token = backend.auth_token().await.map_err(|e| {
        HttpError::runtime_unavailable(format!("cloud credential unavailable: {e}"))
    })?;

    let query = req
        .uri()
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let url = format!("{base}/{path}{query}");

    let method = req.method().clone();
    let backend_session = req
        .headers()
        .get(BACKEND_SESSION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let mut forward_headers = HeaderMap::new();
    for (name, value) in req.headers() {
        if STRIP_REQUEST_HEADERS.contains(&name.as_str()) {
            continue;
        }
        forward_headers.insert(name.clone(), value.clone());
    }
    if let Ok(v) = HeaderValue::from_str(&format!("Bearer {token}")) {
        forward_headers.insert(header::AUTHORIZATION, v);
    }

    // Streaming both ways. Buffering the request would cap prompt size at
    // whatever fits in memory; buffering the response would destroy the
    // token-by-token delivery the agent UI is built on.
    let body_stream = req
        .into_body()
        .into_data_stream()
        .map_err(std::io::Error::other);

    let upstream = state
        .http_client
        .request(method, &url)
        .headers(forward_headers)
        .body(reqwest::Body::wrap_stream(body_stream))
        .send()
        .await
        .map_err(|e| HttpError::runtime_unavailable(format!("upstream request failed: {e}")))?;

    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let chat_completion = path.trim_start_matches('/').ends_with("chat/completions");
    let header_credits = if chat_completion {
        upstream
            .headers()
            .get(CREDITS_HEADER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
    } else {
        None
    };
    let content_type = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let mut out = Response::builder().status(status);
    if let Some(headers) = out.headers_mut() {
        for (name, value) in upstream.headers() {
            if STRIP_RESPONSE_HEADERS.contains(&name.as_str()) {
                continue;
            }
            headers.insert(name.clone(), value.clone());
        }
    }

    // Upstream errors pass through verbatim: agent runtimes branch on the
    // provider's own status codes and error bodies.
    let teamclu_session = backend_session.as_deref().and_then(|backend_session| {
        state
            .runtime_context
            .as_ref()
            .and_then(|ctx| ctx.teamclu_session_for_backend_session(backend_session))
    });
    let ledger = state
        .runtime_context
        .as_ref()
        .map(|ctx| ctx.turn_credits().clone());

    if let (Some(session), Some(ledger), Some(credits)) =
        (teamclu_session.clone(), ledger.clone(), header_credits)
    {
        ledger.add(&session, credits);
    }

    let upstream_stream = upstream.bytes_stream().map_err(std::io::Error::other);
    let body = if chat_completion
        && header_credits.is_none()
        && content_type.contains("text/event-stream")
    {
        let scan = CreditScanStream {
            inner: Box::pin(upstream_stream),
            pending: String::new(),
            skipping_long_line: false,
            credits: None,
            recorded: false,
            finished: false,
            teamclu_session,
            ledger,
        };
        Body::from_stream(scan)
    } else {
        Body::from_stream(upstream_stream)
    };
    out.body(body)
        .map(IntoResponse::into_response)
        .map_err(|e| HttpError::internal(format!("failed to build proxy response: {e}")))
}

/// Longest SSE line the scanner will hold while waiting for a newline.
/// Model deltas stay well under this; an unbounded line is dropped until the
/// next newline so a broken stream cannot grow the proxy without limit.
const MAX_PENDING_LINE: usize = 64 * 1024;

/// Forwards every chunk immediately and records a trailing SSE comment.
/// Scanning never withholds or rewrites bytes the runtime is waiting on.
struct CreditScanStream<S> {
    inner: Pin<Box<S>>,
    pending: String,
    skipping_long_line: bool,
    credits: Option<u64>,
    /// Set once the scanned sum has been added, so EOF and Drop cannot add it again.
    recorded: bool,
    finished: bool,
    teamclu_session: Option<String>,
    ledger: Option<crate::runtime::turn_credits::TurnCreditLedger>,
}

impl<S> CreditScanStream<S> {
    fn feed(&mut self, chunk: &[u8]) {
        self.pending.push_str(&String::from_utf8_lossy(chunk));
        while let Some(pos) = self.pending.find('\n') {
            let mut line = self.pending[..pos].to_string();
            self.pending.drain(..=pos);
            if self.skipping_long_line {
                self.skipping_long_line = false;
                continue;
            }
            if line.ends_with('\r') {
                line.pop();
            }
            if let Some(credits) = parse_credits_comment(&line) {
                self.note_credits(credits);
            }
        }
        if self.pending.len() > MAX_PENDING_LINE {
            self.pending.clear();
            self.skipping_long_line = true;
        }
    }

    fn note_credits(&mut self, credits: u64) {
        self.credits = Some(credits);
        self.record_credits();
    }

    /// Add the scanned sum as soon as the comment is complete. The turn can
    /// persist or go idle before the HTTP body is dropped, and a later add
    /// would miss that take or land on the next turn.
    fn record_credits(&mut self) {
        if self.recorded {
            return;
        }
        let Some(credits) = self.credits else {
            return;
        };
        self.recorded = true;
        if let (Some(session), Some(ledger)) =
            (self.teamclu_session.as_deref(), self.ledger.as_ref())
        {
            ledger.add(session, credits);
        }
    }

    fn finish(&mut self) {
        if self.finished {
            return;
        }
        self.finished = true;
        if !self.skipping_long_line && !self.pending.is_empty() {
            let line = std::mem::take(&mut self.pending);
            if let Some(credits) = parse_credits_comment(line.trim_end_matches('\r')) {
                self.credits = Some(credits);
            }
        }
        self.record_credits();
    }
}

impl<S> Drop for CreditScanStream<S> {
    fn drop(&mut self) {
        self.finish();
    }
}

impl<S, E> Stream for CreditScanStream<S>
where
    S: Stream<Item = Result<Bytes, E>>,
{
    type Item = Result<Bytes, E>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(Ok(bytes))) => {
                self.feed(&bytes);
                Poll::Ready(Some(Ok(bytes)))
            }
            Poll::Ready(Some(Err(err))) => {
                self.finish();
                Poll::Ready(Some(Err(err)))
            }
            Poll::Ready(None) => {
                self.finish();
                Poll::Ready(None)
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

fn parse_credits_comment(line: &str) -> Option<u64> {
    let rest = line.strip_prefix(':')?.trim();
    let value = rest.strip_prefix(CREDITS_COMMENT_PREFIX)?.trim();
    value.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_the_callers_credential_before_forwarding() {
        // The runtime's daemon token must never reach the cloud gateway: it is
        // scoped to this daemon, and the gateway would reject it anyway.
        assert!(STRIP_REQUEST_HEADERS.contains(&"authorization"));
    }

    #[test]
    fn strips_hop_by_hop_framing_in_both_directions() {
        for h in ["connection", "transfer-encoding", "content-length"] {
            assert!(STRIP_REQUEST_HEADERS.contains(&h), "request: {h}");
            assert!(STRIP_RESPONSE_HEADERS.contains(&h), "response: {h}");
        }
    }

    #[test]
    fn keeps_content_type_so_json_and_sse_survive() {
        assert!(!STRIP_REQUEST_HEADERS.contains(&"content-type"));
        assert!(!STRIP_RESPONSE_HEADERS.contains(&"content-type"));
    }

    #[test]
    fn strips_the_backend_session_header_before_forwarding() {
        assert!(STRIP_REQUEST_HEADERS.contains(&BACKEND_SESSION_HEADER));
    }

    #[test]
    fn strips_the_credits_header_before_the_runtime_sees_it() {
        assert!(STRIP_RESPONSE_HEADERS.contains(&CREDITS_HEADER));
    }

    #[test]
    fn reads_credits_from_an_sse_comment() {
        assert_eq!(parse_credits_comment(": teamclu-credits 42"), Some(42));
        assert_eq!(parse_credits_comment(": keep-alive"), None);
        assert_eq!(parse_credits_comment("data: {}"), None);
    }

    #[test]
    fn scan_survives_a_comment_split_across_chunks() {
        let mut scan = CreditScanStream {
            inner: Box::pin(futures_util::stream::empty::<Result<Bytes, std::io::Error>>()),
            pending: String::new(),
            skipping_long_line: false,
            credits: None,
            recorded: false,
            finished: false,
            teamclu_session: None,
            ledger: None,
        };
        scan.feed(b"data: {\"choices\":[]}\n\n: teamclu-");
        scan.feed(b"credits 99\n\n");
        scan.finish();
        assert_eq!(scan.credits, Some(99));
    }

    #[test]
    fn dropping_the_scan_stream_still_records_credits() {
        let ledger = crate::runtime::turn_credits::TurnCreditLedger::new();
        {
            let mut scan = CreditScanStream {
                inner: Box::pin(futures_util::stream::empty::<Result<Bytes, std::io::Error>>()),
                pending: String::new(),
                skipping_long_line: false,
                credits: None,
                recorded: false,
                finished: false,
                teamclu_session: Some("sess-1".into()),
                ledger: Some(ledger.clone()),
            };
            scan.feed(b": teamclu-credits 7\n\n");
        }
        assert_eq!(ledger.take("sess-1"), Some(7));
    }

    #[test]
    fn scan_records_credits_before_the_stream_finishes() {
        let ledger = crate::runtime::turn_credits::TurnCreditLedger::new();
        let mut scan = CreditScanStream {
            inner: Box::pin(futures_util::stream::empty::<Result<Bytes, std::io::Error>>()),
            pending: String::new(),
            skipping_long_line: false,
            credits: None,
            recorded: false,
            finished: false,
            teamclu_session: Some("sess-1".into()),
            ledger: Some(ledger.clone()),
        };
        scan.feed(b": teamclu-credits 7\n\n");
        assert_eq!(ledger.take("sess-1"), Some(7));
        scan.finish();
        assert_eq!(ledger.take("sess-1"), None);
    }

    #[test]
    fn finish_records_a_comment_that_never_got_a_newline() {
        let ledger = crate::runtime::turn_credits::TurnCreditLedger::new();
        let mut scan = CreditScanStream {
            inner: Box::pin(futures_util::stream::empty::<Result<Bytes, std::io::Error>>()),
            pending: String::new(),
            skipping_long_line: false,
            credits: None,
            recorded: false,
            finished: false,
            teamclu_session: Some("sess-1".into()),
            ledger: Some(ledger.clone()),
        };
        scan.feed(b": teamclu-credits 11");
        assert_eq!(ledger.take("sess-1"), None);
        scan.finish();
        assert_eq!(ledger.take("sess-1"), Some(11));
        scan.finish();
        assert_eq!(ledger.take("sess-1"), None);
    }
}
