//! Token connections: this machine sends the write request itself, carrying a
//! token the cloud signed for it.
//!
//! The cloud keeps no credential for such a business system. For one request
//! it signs who asked, the method, the path and the SHA-256 of the body. The
//! daemon sends exactly that request and tells the cloud what happened. The
//! business system decides from the requester's own permissions: carry out,
//! refuse, or hold for a person to approve.
//!
//! One request, sent once: no redirects are followed and nothing is retried.
//! When the answer is lost the write may have happened, and that is what the
//! skill is told.

use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{ACCEPT, CONTENT_TYPE};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::errors::{ErrorCode, HttpError};
use super::team_cloud::CALL_RESULT_UNKNOWN;
use crate::backend::{Backend, BackendResult, CloudReply};

/// The business system reads the token from this header.
const TOKEN_HEADER: &str = "X-TeamClu-Token";
/// On a 403, `required` in this header means: a person may approve this.
const APPROVAL_HEADER: &str = "X-TeamClu-Approval";
/// Under the five minutes a token lasts and the cloud waits for a report.
const SEND_TIMEOUT: Duration = Duration::from_secs(60);
/// How much of the business system's answer is kept.
const MAX_ANSWER_BYTES: usize = 64 * 1024;
/// How much of a refusal is repeated to the skill.
const MAX_REFUSAL_CHARS: usize = 500;

/// The one serialization of a body. These bytes are hashed, and these bytes
/// are sent; serializing twice could give the business system a body the
/// token was not signed for.
pub(crate) fn body_text(body: &Value) -> Result<String, HttpError> {
    if body.is_null() {
        return Ok(String::new());
    }
    serde_json::to_string(body)
        .map_err(|e| HttpError::validation(format!("body cannot be sent as JSON: {e}")))
}

/// Lowercase hex SHA-256; of the empty string when there is no body.
pub(crate) fn body_digest(body: &str) -> String {
    hex::encode(Sha256::digest(body.as_bytes()))
}

/// What the cloud hands out for one request.
pub(crate) struct Grant {
    pub call_id: String,
    pub token: String,
    pub base_url: String,
}

impl Grant {
    pub(crate) fn read(answer: &Value) -> Result<Self, HttpError> {
        let field = |name: &str| {
            answer[name]
                .as_str()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| {
                    HttpError::runtime_unavailable(format!(
                        "the Cloud API answered without {name}; nothing was sent"
                    ))
                })
        };
        Ok(Self {
            call_id: field("callId")?,
            token: field("token")?,
            base_url: field("baseUrl")?,
        })
    }
}

/// Whether the cloud's refusal to sign means "this connection is not mine to
/// sign for": the cloud sends it itself, or it does not know token connections.
/// The caller then takes the path where the cloud sends the request.
pub(crate) fn cloud_sends_it(answer: &BackendResult<CloudReply>) -> bool {
    match answer {
        Ok(reply) => {
            reply.status == 404
                || reply.status == 501
                || (reply.status == 409
                    && reply.body["error"]["code"] == "approval_connection_forward_mode")
        }
        Err(_) => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    /// 2xx.
    Succeeded,
    /// 403 with the approval header: held for a person to approve.
    ApprovalRequired,
    /// Any other 4xx: refused, nothing changed.
    Refused,
    /// Never left this machine.
    NotSent,
    /// Anything else. The write may have happened.
    Unknown,
}

impl Outcome {
    /// The word the cloud records.
    fn reported(self) -> &'static str {
        match self {
            Outcome::Succeeded => "succeeded",
            Outcome::ApprovalRequired => "approval_required",
            Outcome::Refused | Outcome::NotSent => "failed",
            Outcome::Unknown => "unknown",
        }
    }
}

pub(crate) fn classify(status: u16, approval_header: Option<&str>) -> Outcome {
    match status {
        200..=299 => Outcome::Succeeded,
        403 if approval_header.is_some_and(|v| v.trim().eq_ignore_ascii_case("required")) => {
            Outcome::ApprovalRequired
        }
        400..=499 => Outcome::Refused,
        _ => Outcome::Unknown,
    }
}

pub(crate) struct Sent {
    pub outcome: Outcome,
    pub http_status: Option<u16>,
    pub answer: String,
}

impl Sent {
    fn without_answer(outcome: Outcome) -> Self {
        Self {
            outcome,
            http_status: None,
            answer: String::new(),
        }
    }
}

/// A token travels over https only.
#[cfg(not(test))]
fn scheme_allowed(base: &reqwest::Url) -> bool {
    base.scheme() == "https"
}

/// The tests of this crate also reach a stand-in business system on this machine.
#[cfg(test)]
fn scheme_allowed(base: &reqwest::Url) -> bool {
    base.scheme() == "https" || (base.scheme() == "http" && base.host_str() == Some("127.0.0.1"))
}

/// `base_url + path`, refused unless it still points at the connection's own
/// host: a path must not be able to send the token somewhere else.
pub(crate) fn target_url(base_url: &str, path: &str) -> Option<reqwest::Url> {
    let base = reqwest::Url::parse(base_url.trim()).ok()?;
    if !scheme_allowed(&base) || !path.starts_with('/') {
        return None;
    }
    let url = reqwest::Url::parse(&format!("{}{path}", base_url.trim().trim_end_matches('/'))).ok()?;
    let same_place = url.scheme() == base.scheme()
        && url.host_str() == base.host_str()
        && url.port_or_known_default() == base.port_or_known_default()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.path().starts_with(base.path().trim_end_matches('/'));
    same_place.then_some(url)
}

/// Sends the request once and reads what came back.
pub(crate) async fn send(grant: &Grant, method: &str, path: &str, body: &str) -> Sent {
    let (Some(url), Ok(method)) = (
        target_url(&grant.base_url, path),
        reqwest::Method::from_bytes(method.as_bytes()),
    ) else {
        return Sent::without_answer(Outcome::NotSent);
    };
    let Ok(client) = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(SEND_TIMEOUT)
        .build()
    else {
        return Sent::without_answer(Outcome::NotSent);
    };
    let mut request = client
        .request(method, url)
        .header(TOKEN_HEADER, &grant.token)
        .header("Idempotency-Key", &grant.call_id)
        .header(ACCEPT, "application/json");
    if !body.is_empty() {
        request = request
            .header(CONTENT_TYPE, "application/json")
            .body(body.to_owned());
    }
    let mut response = match request.send().await {
        Ok(response) => response,
        // The connection was never made, so nothing was sent.
        Err(e) if e.is_connect() => return Sent::without_answer(Outcome::NotSent),
        Err(_) => return Sent::without_answer(Outcome::Unknown),
    };
    let status = response.status().as_u16();
    let approval = response
        .headers()
        .get(APPROVAL_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let mut raw: Vec<u8> = Vec::new();
    // The outcome is the status; a body that stops halfway does not change it.
    while raw.len() < MAX_ANSWER_BYTES {
        match response.chunk().await {
            Ok(Some(chunk)) => raw.extend_from_slice(&chunk),
            _ => break,
        }
    }
    raw.truncate(MAX_ANSWER_BYTES);
    // A business system that echoes its request headers must not hand the token on.
    let answer = String::from_utf8_lossy(&raw).replace(&grant.token, "***");
    Sent {
        outcome: classify(status, approval.as_deref()),
        http_status: Some(status),
        answer,
    }
}

async fn report(
    backend: &Arc<dyn Backend>,
    team_id: &str,
    call_id: &str,
    sent: &Sent,
    held_body: Option<&str>,
) -> BackendResult<CloudReply> {
    let mut result = json!({
        "outcome": sent.outcome.reported(),
        "httpStatus": sent.http_status,
    });
    if let Some(body) = held_body {
        result["bodyText"] = json!(body);
    }
    backend
        .cloud_request(
            reqwest::Method::POST,
            &format!(
                "/v1/teams/{}/approval-tokens/{}/result",
                urlencoding::encode(team_id),
                urlencoding::encode(call_id)
            ),
            Some(result),
        )
        .await
}

fn cloud_refusal(reply: &CloudReply) -> String {
    reply.body["error"]["message"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Cloud API answered {}", reply.status))
}

/// Sends one request with its token, tells the cloud what happened, and
/// answers the skill in the shape of a call the cloud sent itself:
/// `{decision: "allow", result}` or `{decision: "require_approval", request}`.
pub(crate) async fn send_and_report(
    backend: &Arc<dyn Backend>,
    team_id: &str,
    grant: &Grant,
    method: &str,
    path: &str,
    body: &str,
) -> Result<Value, HttpError> {
    let sent = send(grant, method, path, body).await;
    let held = (sent.outcome == Outcome::ApprovalRequired).then_some(body);
    let reported = report(backend, team_id, &grant.call_id, &sent, held).await;
    match sent.outcome {
        Outcome::Succeeded => {
            // The write happened; a lost report must not make it look otherwise.
            if !matches!(&reported, Ok(r) if (200..300).contains(&r.status)) {
                tracing::warn!(call_id = %grant.call_id, "approval token: the result was not recorded in the cloud");
            }
            Ok(json!({
                "decision": "allow",
                "result": { "httpStatus": sent.http_status, "body": sent.answer },
            }))
        }
        Outcome::ApprovalRequired => {
            let reply = reported.map_err(|e| {
                HttpError::runtime_unavailable(format!(
                    "the business system asks for an approval, but the request could not be registered ({e}); nothing was changed"
                ))
            })?;
            if !(200..300).contains(&reply.status) {
                return Err(HttpError::new(
                    ErrorCode::Conflict,
                    format!(
                        "the business system asks for an approval, but the request was not registered: {}; nothing was changed",
                        cloud_refusal(&reply)
                    ),
                ));
            }
            if reply.body["decision"] != "require_approval" {
                // Already approved once, and the business system holds it again.
                return Err(HttpError::validation(
                    "the business system still asks for an approval after one was given; nothing was changed",
                ));
            }
            Ok(json!({ "decision": "require_approval", "request": reply.body["request"] }))
        }
        Outcome::Refused => {
            let said: String = sent.answer.chars().take(MAX_REFUSAL_CHARS).collect();
            Err(HttpError::validation(format!(
                "the business system answered {}: {said}",
                sent.http_status.unwrap_or_default()
            )))
        }
        Outcome::NotSent => Err(HttpError::validation(
            "the business system could not be reached; nothing was sent",
        )),
        Outcome::Unknown => Err(HttpError::new(ErrorCode::Conflict, CALL_RESULT_UNKNOWN)),
    }
}

/// A stand-in business system on this machine: it keeps what it was sent and
/// answers what the test told it to.
#[cfg(test)]
pub(crate) mod stand_in {
    use std::sync::{Arc, Mutex};

    use axum::body::{Body, Bytes};
    use axum::http::{HeaderMap, Method, Response, Uri};

    #[derive(Clone, Debug)]
    pub(crate) struct Seen {
        pub method: String,
        /// Path and query, as received.
        pub target: String,
        pub headers: HeaderMap,
        pub body: String,
    }

    impl Seen {
        pub(crate) fn header(&self, name: &str) -> Option<&str> {
            self.headers.get(name).and_then(|v| v.to_str().ok())
        }
    }

    #[derive(Clone)]
    struct Answer {
        status: u16,
        headers: Vec<(String, String)>,
        body: String,
    }

    pub(crate) struct BusinessSystem {
        pub base_url: String,
        seen: Arc<Mutex<Vec<Seen>>>,
        answer: Arc<Mutex<Answer>>,
        task: tokio::task::JoinHandle<()>,
    }

    impl BusinessSystem {
        pub(crate) async fn answering(status: u16, headers: &[(&str, &str)], body: &str) -> Self {
            let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
            let answer = Arc::new(Mutex::new(Answer {
                status,
                headers: Vec::new(),
                body: String::new(),
            }));
            let (seen_by_handler, answer_for_handler) = (seen.clone(), answer.clone());
            let app = axum::Router::new().fallback(
                move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
                    let (seen, answer) = (seen_by_handler.clone(), answer_for_handler.clone());
                    async move {
                        seen.lock().unwrap().push(Seen {
                            method: method.to_string(),
                            target: uri
                                .path_and_query()
                                .map(|p| p.to_string())
                                .unwrap_or_default(),
                            headers,
                            body: String::from_utf8_lossy(&body).into_owned(),
                        });
                        let answer = answer.lock().unwrap().clone();
                        let mut response = Response::builder().status(answer.status);
                        for (name, value) in &answer.headers {
                            response = response.header(name.as_str(), value.as_str());
                        }
                        response.body(Body::from(answer.body)).unwrap()
                    }
                },
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base_url = format!("http://{}", listener.local_addr().unwrap());
            let task = tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            let system = Self {
                base_url,
                seen,
                answer,
                task,
            };
            system.answer_with(status, headers, body);
            system
        }

        pub(crate) fn answer_with(&self, status: u16, headers: &[(&str, &str)], body: &str) {
            *self.answer.lock().unwrap() = Answer {
                status,
                headers: headers
                    .iter()
                    .map(|(name, value)| (name.to_string(), value.to_string()))
                    .collect(),
                body: body.to_owned(),
            };
        }

        pub(crate) fn seen(&self) -> Vec<Seen> {
            self.seen.lock().unwrap().clone()
        }
    }

    impl Drop for BusinessSystem {
        fn drop(&mut self) {
            self.task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::stand_in::BusinessSystem;
    use super::*;
    use crate::backend::mock::MockBackend;

    const TEAM: &str = "team-token-test";
    const BODY: &str = r#"{"phone":"13900000000"}"#;

    fn grant_for(system: &BusinessSystem) -> Grant {
        Grant {
            call_id: "call-1".into(),
            token: "tok-abc".into(),
            base_url: system.base_url.clone(),
        }
    }

    fn cloud() -> (Arc<MockBackend>, Arc<dyn Backend>) {
        let mock = Arc::new(MockBackend::with_identity(TEAM, "agent-me"));
        let backend: Arc<dyn Backend> = mock.clone();
        (mock, backend)
    }

    fn result_path(call_id: &str) -> String {
        format!("/v1/teams/{TEAM}/approval-tokens/{call_id}/result")
    }

    /// The one report the cloud got, as (path, body).
    fn the_report(mock: &MockBackend) -> (String, Value) {
        let sent = mock.state().cloud_requests.clone();
        assert_eq!(sent.len(), 1, "one report, nothing else: {sent:?}");
        let (method, path, body) = sent.into_iter().next().unwrap();
        assert_eq!(method, "POST");
        (path, body.unwrap())
    }

    #[tokio::test]
    async fn a_request_is_sent_once_with_its_token_and_the_result_is_reported() {
        let system = BusinessSystem::answering(200, &[], r#"{"id":"C001"}"#).await;
        let (mock, backend) = cloud();
        let answer = send_and_report(
            &backend,
            TEAM,
            &grant_for(&system),
            "PATCH",
            "/customers/C001?notify=1",
            BODY,
        )
        .await
        .unwrap();
        assert_eq!(answer["decision"], "allow");
        assert_eq!(answer["result"]["httpStatus"], 200);
        assert_eq!(answer["result"]["body"], r#"{"id":"C001"}"#);

        let seen = system.seen();
        assert_eq!(seen.len(), 1, "sent once");
        assert_eq!(seen[0].method, "PATCH");
        assert_eq!(seen[0].target, "/customers/C001?notify=1");
        assert_eq!(seen[0].header("x-teamclu-token"), Some("tok-abc"));
        assert_eq!(seen[0].header("idempotency-key"), Some("call-1"));
        assert_eq!(seen[0].header("content-type"), Some("application/json"));
        assert_eq!(seen[0].header("authorization"), None);
        assert_eq!(seen[0].body, BODY, "the bytes the digest was taken of");

        let (path, report) = the_report(&mock);
        assert_eq!(path, result_path("call-1"));
        assert_eq!(report, json!({ "outcome": "succeeded", "httpStatus": 200 }));
    }

    #[tokio::test]
    async fn a_request_without_a_body_is_sent_without_one() {
        let system = BusinessSystem::answering(204, &[], "").await;
        let (_mock, backend) = cloud();
        let answer = send_and_report(
            &backend,
            TEAM,
            &grant_for(&system),
            "DELETE",
            "/customers/C002",
            "",
        )
        .await
        .unwrap();
        assert_eq!(answer["result"]["httpStatus"], 204);
        let seen = system.seen();
        assert_eq!(seen[0].method, "DELETE");
        assert_eq!(seen[0].body, "");
        assert_eq!(seen[0].header("content-type"), None);
    }

    #[tokio::test]
    async fn a_held_request_is_registered_with_the_body_that_was_sent() {
        let system =
            BusinessSystem::answering(403, &[("X-TeamClu-Approval", "required")], "{}").await;
        let (mock, backend) = cloud();
        mock.state().cloud_replies.insert(
            format!("POST {}", result_path("call-1")),
            CloudReply {
                status: 200,
                body: json!({
                    "recorded": true,
                    "decision": "require_approval",
                    "request": { "id": "req-1", "status": "pending" }
                }),
            },
        );
        let answer = send_and_report(
            &backend,
            TEAM,
            &grant_for(&system),
            "PATCH",
            "/customers/C001",
            BODY,
        )
        .await
        .unwrap();
        assert_eq!(
            answer,
            json!({ "decision": "require_approval", "request": { "id": "req-1", "status": "pending" } })
        );
        assert_eq!(system.seen().len(), 1);
        let (_, report) = the_report(&mock);
        assert_eq!(
            report,
            json!({ "outcome": "approval_required", "httpStatus": 403, "bodyText": BODY })
        );
    }

    #[tokio::test]
    async fn a_held_request_the_cloud_does_not_register_is_an_error() {
        let system =
            BusinessSystem::answering(403, &[("X-TeamClu-Approval", "required")], "{}").await;
        let (mock, backend) = cloud();
        mock.state().cloud_replies.insert(
            format!("POST {}", result_path("call-1")),
            CloudReply {
                status: 409,
                body: json!({ "error": { "code": "no_eligible_approver", "message": "nobody can approve this" } }),
            },
        );
        let refused = send_and_report(&backend, TEAM, &grant_for(&system), "PATCH", "/c", BODY)
            .await
            .unwrap_err();
        assert_eq!(refused.code, ErrorCode::Conflict);
        assert!(refused.detail.contains("nobody can approve this"));
        assert!(refused.detail.contains("nothing was changed"));

        // Approved once already: the cloud records it and makes no second request.
        mock.state().cloud_replies.insert(
            format!("POST {}", result_path("call-1")),
            CloudReply {
                status: 200,
                body: json!({ "recorded": true, "request": { "id": "req-1", "status": "failed" } }),
            },
        );
        let again = send_and_report(&backend, TEAM, &grant_for(&system), "PATCH", "/c", BODY)
            .await
            .unwrap_err();
        assert!(again.detail.contains("still asks for an approval"));
    }

    #[tokio::test]
    async fn a_refusal_is_repeated_and_reported_as_failed() {
        let system =
            BusinessSystem::answering(422, &[], r#"{"error":"phone is not valid"}"#).await;
        let (mock, backend) = cloud();
        let refused = send_and_report(&backend, TEAM, &grant_for(&system), "PATCH", "/c", BODY)
            .await
            .unwrap_err();
        assert_eq!(refused.code, ErrorCode::ValidationFailed);
        assert!(refused.detail.contains("422"));
        assert!(refused.detail.contains("phone is not valid"));
        assert!(!refused.detail.contains(CALL_RESULT_UNKNOWN));
        let (_, report) = the_report(&mock);
        assert_eq!(report, json!({ "outcome": "failed", "httpStatus": 422 }));

        // A plain 403 is a refusal too: only the header asks for an approval.
        system.answer_with(403, &[], "forbidden");
        mock.state().cloud_requests.clear();
        send_and_report(&backend, TEAM, &grant_for(&system), "PATCH", "/c", BODY)
            .await
            .unwrap_err();
        let (_, report) = the_report(&mock);
        assert_eq!(report, json!({ "outcome": "failed", "httpStatus": 403 }));
    }

    #[tokio::test]
    async fn a_server_error_or_a_redirect_leaves_the_result_unknown() {
        let system = BusinessSystem::answering(502, &[], "bad gateway").await;
        let (mock, backend) = cloud();
        let lost = send_and_report(&backend, TEAM, &grant_for(&system), "POST", "/orders", BODY)
            .await
            .unwrap_err();
        assert_eq!(lost.code, ErrorCode::Conflict);
        assert_eq!(lost.detail, CALL_RESULT_UNKNOWN);
        let (_, report) = the_report(&mock);
        assert_eq!(report, json!({ "outcome": "unknown", "httpStatus": 502 }));

        let elsewhere = format!("{}/somewhere-else", system.base_url);
        system.answer_with(307, &[("Location", elsewhere.as_str())], "");
        mock.state().cloud_requests.clear();
        let moved = send_and_report(&backend, TEAM, &grant_for(&system), "POST", "/orders", BODY)
            .await
            .unwrap_err();
        assert_eq!(moved.detail, CALL_RESULT_UNKNOWN);
        let seen = system.seen();
        assert_eq!(seen.len(), 2, "the redirect was not followed");
        assert!(seen.iter().all(|s| s.target == "/orders"));
        let (_, report) = the_report(&mock);
        assert_eq!(report, json!({ "outcome": "unknown", "httpStatus": 307 }));
    }

    #[tokio::test]
    async fn a_business_system_that_cannot_be_reached_was_sent_nothing() {
        // A port nothing listens on.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let (mock, backend) = cloud();
        let grant = Grant {
            call_id: "call-1".into(),
            token: "tok-abc".into(),
            base_url,
        };
        let unreachable = send_and_report(&backend, TEAM, &grant, "POST", "/orders", BODY)
            .await
            .unwrap_err();
        assert_eq!(unreachable.code, ErrorCode::ValidationFailed);
        assert!(unreachable.detail.contains("nothing was sent"));
        let (_, report) = the_report(&mock);
        assert_eq!(report, json!({ "outcome": "failed", "httpStatus": null }));
    }

    #[tokio::test]
    async fn a_path_that_leaves_the_connection_is_not_sent() {
        let system = BusinessSystem::answering(200, &[], "{}").await;
        let (mock, backend) = cloud();
        for path in ["orders", "@127.0.0.1:1/orders", "/orders#x"] {
            let refused = send_and_report(&backend, TEAM, &grant_for(&system), "POST", path, BODY)
                .await
                .unwrap_err();
            assert!(refused.detail.contains("nothing was sent"), "{path}");
        }
        let outside = Grant {
            call_id: "call-1".into(),
            token: "tok-abc".into(),
            base_url: "http://crm.example.com".into(),
        };
        send_and_report(&backend, TEAM, &outside, "POST", "/orders", BODY)
            .await
            .unwrap_err();
        assert!(system.seen().is_empty());
        let reports = mock.state().cloud_requests.clone();
        assert_eq!(reports.len(), 4);
        assert!(reports
            .iter()
            .all(|(_, _, body)| body.as_ref().unwrap()["outcome"] == "failed"));
    }

    #[tokio::test]
    async fn a_success_stands_when_the_report_is_lost_and_the_token_is_never_repeated() {
        let system =
            BusinessSystem::answering(200, &[], r#"{"echo":{"x-teamclu-token":"tok-abc"}}"#).await;
        let (mock, backend) = cloud();
        mock.state().cloud_replies.insert(
            format!("POST {}", result_path("call-1")),
            CloudReply {
                status: 503,
                body: Value::Null,
            },
        );
        let answer = send_and_report(&backend, TEAM, &grant_for(&system), "POST", "/orders", BODY)
            .await
            .unwrap();
        assert_eq!(answer["decision"], "allow");
        let said = answer["result"]["body"].as_str().unwrap();
        assert!(!said.contains("tok-abc"));
        assert!(said.contains("***"));
    }

    #[test]
    fn a_grant_needs_its_three_parts() {
        let full = json!({ "callId": "c", "token": "t", "baseUrl": "https://crm.example.com" });
        assert_eq!(Grant::read(&full).unwrap().base_url, "https://crm.example.com");
        for missing in ["callId", "token", "baseUrl"] {
            let mut partial = full.clone();
            partial[missing] = json!("  ");
            let refused = Grant::read(&partial).err().unwrap();
            assert!(refused.detail.contains(missing));
            assert!(refused.detail.contains("nothing was sent"));
        }
    }

    #[test]
    fn the_digest_is_of_the_bytes_that_are_sent() {
        let text = body_text(&json!({ "phone": "13800000000" })).unwrap();
        assert_eq!(text, r#"{"phone":"13800000000"}"#);
        assert_eq!(body_digest(&text).len(), 64);
        assert_eq!(body_text(&Value::Null).unwrap(), "");
        assert_eq!(
            body_digest(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn only_a_403_with_the_header_asks_for_approval() {
        assert_eq!(classify(200, None), Outcome::Succeeded);
        assert_eq!(classify(204, None), Outcome::Succeeded);
        assert_eq!(classify(403, Some("required")), Outcome::ApprovalRequired);
        assert_eq!(classify(403, Some(" Required ")), Outcome::ApprovalRequired);
        assert_eq!(classify(403, None), Outcome::Refused);
        assert_eq!(classify(403, Some("no")), Outcome::Refused);
        assert_eq!(classify(409, Some("required")), Outcome::Refused);
        assert_eq!(classify(404, None), Outcome::Refused);
        assert_eq!(classify(302, None), Outcome::Unknown);
        assert_eq!(classify(500, None), Outcome::Unknown);
        assert_eq!(classify(503, Some("required")), Outcome::Unknown);
    }

    #[test]
    fn the_request_stays_on_the_connections_host() {
        let ok = target_url("https://crm.example.com", "/customers/C1?x=1").unwrap();
        assert_eq!(ok.as_str(), "https://crm.example.com/customers/C1?x=1");
        let under = target_url("https://crm.example.com/api/", "/customers/C1").unwrap();
        assert_eq!(under.as_str(), "https://crm.example.com/api/customers/C1");

        assert!(target_url("https://crm.example.com", "customers").is_none());
        assert!(target_url("https://crm.example.com", "@other.example.com/x").is_none());
        assert!(target_url("https://crm.example.com", "/x#frag").is_none());
        assert!(target_url("http://crm.example.com", "/x").is_none());
        assert!(target_url("not a url", "/x").is_none());
    }

    #[test]
    fn a_refusal_to_sign_falls_back_only_when_the_cloud_sends_it() {
        let reply = |status: u16, code: &str| -> BackendResult<CloudReply> {
            Ok(CloudReply {
                status,
                body: json!({ "error": { "code": code, "message": "x" } }),
            })
        };
        assert!(cloud_sends_it(&reply(409, "approval_connection_forward_mode")));
        assert!(cloud_sends_it(&reply(404, "not_found")));
        assert!(cloud_sends_it(&reply(501, "not_supported")));
        assert!(!cloud_sends_it(&reply(409, "requester_email_missing")));
        assert!(!cloud_sends_it(&reply(403, "requester_unresolved")));
        assert!(!cloud_sends_it(&reply(201, "")));
    }
}
