//! Liveness pings answered in the MQTT receive loop, ahead of the message pump.
//!
//! Every other RPC goes through the durable inbox into the daemon's single
//! message pump, which runs handlers inline — `runtimeStart` included. A pi host
//! cold start holds that pump for seconds (≈12s on armbian), and anything that
//! arrives meanwhile queues behind it. A client that probes liveness with a
//! short timeout before runtimeStart (#2151) would then read a busy daemon as
//! offline (#2157).
//!
//! So `RpcRequest.ping` addressed to this actor is answered right here, from
//! the worker that polls the event loop: it proves the process and its broker
//! link are alive, which is all a liveness probe asks. It is not persisted and
//! never reaches the pump. The daemon advertises this with
//! `ActorPresence.fast_liveness`; clients only probe a daemon that does.

use prost::Message;

use crate::mqtt::Topics;
use crate::proto::teamclu::{rpc_request::Method, RpcRequest, RpcResponse};

/// The response to publish when `topic`/`payload` is a ping for this actor.
///
/// Returns `(response topic, encoded RpcResponse)`, or `None` for anything
/// else — which then takes the normal durable path unchanged. `support_mode`
/// keeps the broker shut the way `handle_rpc_request` does: in support mode the
/// ping falls through and the pump answers it with its usual refusal.
pub(crate) fn ping_reply(
    topics: &Topics,
    topic: &str,
    payload: &[u8],
    support_mode: bool,
) -> Option<(String, Vec<u8>)> {
    if topic != topics.actor_rpc_req() || support_mode {
        return None;
    }
    let request = RpcRequest::decode(payload).ok()?;
    if !matches!(request.method, Some(Method::Ping(_))) {
        return None;
    }
    let requester = request.requester_actor_id.trim();
    if requester.is_empty() {
        return None;
    }
    let response = RpcResponse {
        request_id: request.request_id.clone(),
        success: true,
        error: String::new(),
        requester_client_id: request.requester_client_id.clone(),
        requester_actor_id: request.requester_actor_id.clone(),
        result: None,
    };
    Some((topics.rpc_res_for(requester), response.encode_to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::teamclu::{FetchWorkspacesRequest, PingRequest};

    fn topics() -> Topics {
        Topics::new("team-1", "daemon-1")
    }

    fn request(method: Method, requester: &str) -> Vec<u8> {
        RpcRequest {
            request_id: "req-1".into(),
            requester_client_id: "client-1".into(),
            requester_actor_id: requester.into(),
            method: Some(method),
        }
        .encode_to_vec()
    }

    #[test]
    fn answers_a_ping_on_its_own_rpc_req_topic() {
        let payload = request(Method::Ping(PingRequest {}), "member-1");
        let (topic, bytes) =
            ping_reply(&topics(), "amux/team-1/daemon-1/rpc/req", &payload, false).unwrap();

        assert_eq!(topic, "amux/team-1/member-1/rpc/res");
        let response = RpcResponse::decode(bytes.as_slice()).unwrap();
        assert_eq!(response.request_id, "req-1");
        assert!(response.success);
        assert_eq!(response.requester_actor_id, "member-1");
        assert_eq!(response.requester_client_id, "client-1");
        assert!(response.result.is_none());
    }

    #[test]
    fn leaves_every_other_method_to_the_pump() {
        let payload = request(
            Method::FetchWorkspaces(FetchWorkspacesRequest {}),
            "member-1",
        );
        assert!(ping_reply(&topics(), "amux/team-1/daemon-1/rpc/req", &payload, false).is_none());
    }

    #[test]
    fn ignores_a_ping_on_another_topic() {
        let payload = request(Method::Ping(PingRequest {}), "member-1");
        assert!(ping_reply(&topics(), "amux/team-1/daemon-2/rpc/req", &payload, false).is_none());
        assert!(ping_reply(&topics(), "amux/team-1/daemon-1/notify", &payload, false).is_none());
    }

    #[test]
    fn needs_a_requester_to_reply_to() {
        let payload = request(Method::Ping(PingRequest {}), "  ");
        assert!(ping_reply(&topics(), "amux/team-1/daemon-1/rpc/req", &payload, false).is_none());
    }

    #[test]
    fn stays_shut_in_support_mode() {
        let payload = request(Method::Ping(PingRequest {}), "member-1");
        assert!(ping_reply(&topics(), "amux/team-1/daemon-1/rpc/req", &payload, true).is_none());
    }

    #[test]
    fn ignores_garbage() {
        assert!(ping_reply(
            &topics(),
            "amux/team-1/daemon-1/rpc/req",
            &[0xff, 0xff],
            false
        )
        .is_none());
    }
}
