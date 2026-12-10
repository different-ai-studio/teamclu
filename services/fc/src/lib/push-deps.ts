import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { REALTIME_TRANSPORT_OPTS } from './supabase-repo/shared.js';
import { createApnsJwtCache } from './apns-jwt.js';
import { createApnsClient, createApnsTransportPool } from './apns.js';
import { createMqttPublisher } from './mqtt-client.js';
import { aliyunPushFromEnv } from './aliyun-push.js';

// ---------------------------------------------------------------------------
// Push-notification dependency wiring (APNS + MQTT + token store).
//
// Extracted from admin-handlers.ts. `dispatchPush` (push-dispatch.ts) consumes
// this dep bundle. It is lazily built and cached so the cold path stays cheap.
// ---------------------------------------------------------------------------

const SUPABASE_URL_FN       = () => process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const APNS_PRIVATE_KEY_P8   = () => process.env.APNS_PRIVATE_KEY_P8 || '';
const APNS_KEY_ID           = () => process.env.APNS_KEY_ID || '';
const APNS_TEAM_ID          = () => process.env.APNS_TEAM_ID || '';
const APNS_TOPIC            = () => process.env.APNS_TOPIC || '';
const APNS_ENV              = () => (process.env.APNS_ENV || 'production').toLowerCase();

const MQTT_USERNAME         = () => process.env.MQTT_USERNAME || '';
const MQTT_PASSWORD         = () => process.env.MQTT_PASSWORD || '';

// Address FC itself dials. Clients never see it: /v1/config/bootstrap reads
// MQTT_BROKER_URL only (routes/config.ts). MQTT_INTERNAL_URL lets the FC
// container reach EMQX at mqtt://emqx:1883 while clients still receive a host
// they can resolve (127.0.0.1 on a laptop, the public listener in production).
//
// Blank counts as unset. Compose and Dokploy inject an allowlisted-but-empty
// var as `""`, and `""` is not nullish — a `??` fallback would dial an empty
// URL and drop every publish. That is the #634 failure mode, on the publisher
// this time. Do not fold this back into the client-facing var.
export function mqttPublisherUrl(env: NodeJS.ProcessEnv = process.env): string {
  const internal = env.MQTT_INTERNAL_URL?.trim();
  if (internal) return internal;
  return env.MQTT_BROKER_URL?.trim() || '';
}

function buildApns() {
  const jwt = createApnsJwtCache({
    privateKeyP8: APNS_PRIVATE_KEY_P8(),
    keyId: APNS_KEY_ID(),
    teamId: APNS_TEAM_ID(),
  });
  return createApnsClient({
    jwt, topic: APNS_TOPIC(),
    // Per token row: its apns_environment picks the host, APNS_ENV when null.
    transportFor: createApnsTransportPool({ defaultEnvironment: APNS_ENV() }),
  });
}

function buildMqtt() {
  const url = mqttPublisherUrl();
  return url
    ? createMqttPublisher({
        url,
        username: MQTT_USERNAME(),
        password: MQTT_PASSWORD(),
      })
    : null;
}

let _pushDeps: ReturnType<typeof buildPushDeps> | null = null;
function buildPushDeps() {
  // realtime: the transport is mandatory on Node 20 — see REALTIME_TRANSPORT_OPTS.
  // Without it createClient() throws before this function ever returns, so every
  // /push/dispatch answered 500 and no notification could be sent regardless of
  // how APNS_* was configured. Every other createClient() in FC already passes it.
  const sbClient = createSupabaseClient(SUPABASE_URL_FN(), SUPABASE_SERVICE_ROLE(), {
    auth: { persistSession: false },
    // `as any`: @types/ws declares its own Event, structurally incompatible with
    // the DOM Event in RealtimeClientOptions. supabase.ts sidesteps the same
    // clash by typing its local copy `any`; the runtime value is identical.
    realtime: REALTIME_TRANSPORT_OPTS as any,
  });
  const sb = {
    rpc: (name: string, args: unknown) => sbClient.schema("amux").rpc(name, args as Record<string, unknown>),
    // `provider` narrows the match: an EMAS deviceId and an APNs token live in
    // different namespaces, and a dead one of each must not revoke the other.
    //
    // schema("amux"): this client's default schema is `public`, which has no
    // device_push_tokens, and the error was never checked — so a dead token
    // was never actually revoked and FC kept pushing to it.
    revokeToken: async (token: string, provider: string | null = null) => {
      let query = sbClient.schema("amux").from('device_push_tokens')
        .update({ revoked_at: new Date().toISOString() })
        .eq('token', token)
        .is('revoked_at', null);
      if (provider) query = query.eq('provider', provider);
      const { error } = await query;
      if (error) console.error('[push] token revoke failed', { provider, error: error.message });
    },
    // Agent participants of a session, for the agent-inbox fan-out.
    //
    // `list_session_push_targets` cannot serve this: it filters
    // `actor_type = 'member'` in the function body, so agents never appear.
    // Two plain queries instead of a new RPC — that would be a migration, and
    // belayo applies those by hand.
    listSessionAgentActorIds: async (sessionId: string, excludeActorId: string | null) => {
      const { data: rows, error: partsError } = await sbClient.schema("amux")
        .from('session_participants')
        .select('actor_id')
        .eq('session_id', sessionId);
      if (partsError) throw partsError;
      const actorIds = (rows ?? [])
        .map((row: { actor_id: string | null }) => row.actor_id)
        .filter((id: string | null): id is string => Boolean(id) && id !== excludeActorId);
      if (actorIds.length === 0) return [];
      const { data: actors, error: actorsError } = await sbClient.schema("amux")
        .from('actors')
        .select('id')
        .eq('actor_type', 'agent')
        .in('id', actorIds);
      if (actorsError) throw actorsError;
      return (actors ?? []).map((row: { id: string }) => row.id);
    },
    // ActivityKit tokens registered for a session's agent-turn Live Activity
    // (20261202000100). Clients cannot read the table; this is the only reader.
    //
    // Each row also carries the APNs topic/host of the same device's push
    // token registration: an ActivityKit token is minted by the same build,
    // so a debug build's activity token only works on the sandbox host too.
    listLiveActivityTokens: async (sessionId: string) => {
      const { data, error } = await sbClient.schema("amux")
        .from('live_activity_tokens')
        .select('user_id, device_id, token, agent_actor_id, updated_at')
        .eq('session_id', sessionId);
      if (error) throw error;
      const rows = (data ?? []) as Array<{
        user_id: string; device_id: string; token: string;
        agent_actor_id: string | null; updated_at: string | null;
      }>;
      if (rows.length === 0) return [];
      const userIds = [...new Set(rows.map((r) => r.user_id))];
      const routes = new Map<string, { apns_topic: string | null; apns_environment: string | null }>();
      try {
        const { data: devices, error: devErr } = await sbClient.schema("amux")
          .from('device_push_tokens')
          .select('user_id, device_id, apns_topic, apns_environment')
          .eq('provider', 'apns')
          .is('revoked_at', null)
          .in('user_id', userIds);
        if (devErr) throw devErr;
        for (const d of (devices ?? []) as Array<any>) {
          routes.set(`${d.user_id}\u0000${d.device_id}`, {
            apns_topic: d.apns_topic ?? null,
            apns_environment: d.apns_environment ?? null,
          });
        }
      } catch (err) {
        // Best-effort: without it the end goes out with APNS_TOPIC / APNS_ENV.
        console.error('[live-activity] device route lookup failed', { sessionId, error: String(err) });
      }
      return rows.map((r) => ({
        ...r,
        apns_topic: routes.get(`${r.user_id}\u0000${r.device_id}`)?.apns_topic ?? null,
        apns_environment: routes.get(`${r.user_id}\u0000${r.device_id}`)?.apns_environment ?? null,
      }));
    },
    // By token value, not by (user, device): a device that started a new
    // activity meanwhile has already replaced its row with a fresh token.
    deleteLiveActivityTokens: async (sessionId: string, tokens: string[]) => {
      if (tokens.length === 0) return;
      const { error } = await sbClient.schema("amux")
        .from('live_activity_tokens')
        .delete()
        .eq('session_id', sessionId)
        .in('token', tokens);
      if (error) throw error;
    },
    // Sender's kind and avatar, for the notification service extension's
    // avatar thumbnail. Best-effort: a miss just means a lettered avatar.
    actorProfile: async (actorId: string) => {
      const { data, error } = await sbClient.schema("amux")
        .from('actors')
        .select('actor_type, avatar_url')
        .eq('id', actorId)
        .maybeSingle();
      if (error) throw error;
      return data ? { kind: data.actor_type as string, avatarUrl: (data.avatar_url as string | null) ?? null } : null;
    },
  };
  // Android via Aliyun EMAS (#2234); null when ALIYUN_PUSH_* is not set.
  return { sb, apns: buildApns(), mqtt: buildMqtt(), aliyun: aliyunPushFromEnv() };
}
export function pushDeps() {
  if (_pushDeps) return _pushDeps;
  _pushDeps = buildPushDeps();
  return _pushDeps;
}
