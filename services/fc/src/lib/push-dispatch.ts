// services/fc/src/lib/push-dispatch.ts
import { inDnd, isForegroundDevice, messagePreviewText, truncate } from './push-filters.js';
import { encodeMessageCreatedLiveEvent } from './live-message-envelope.js';
import { sessionLiveTopic } from './mqtt-topics.js';
import { isDeadTokenResponse } from './apns.js';
import { notificationPlainText } from './notification-text.js';

/** Payload version on `<agent>/inbox`. Bump when the shape changes. */
const AGENT_INBOX_PAYLOAD_VERSION = 1;

/**
 * Deliver a message to every agent participant's own inbox topic.
 *
 * This is the agent's *only* delivery path (#1455 Phase 1): a daemon no longer
 * subscribes to `session/<sid>/live` to hear inbound messages, so a publish
 * that does not happen here is a message the agent never sees until its next
 * reconcile.
 *
 * Two consequences for the code below:
 *
 *  - It runs BEFORE `push_idempotency_claim`. That claim exists to stop a
 *    duplicate APNs alert; letting it gate this path would mean a retried or
 *    re-entered dispatch silently skips the agent. Re-publishing is harmless
 *    the other way round — the daemon dedups on `message_id`.
 *  - Failures are logged with the ids needed to chase them, not swallowed
 *    quietly. The daemon's reconcile-on-connect is the backstop, but a silent
 *    failure here is indistinguishable from "nobody was mentioned".
 *
 * The payload carries the whole `amux.messages` row. Trace bodies stay out of
 * MQTT: `metadata.trace` is a pointer into OSS (§7.2) and the agent fetches it
 * on demand.
 */
export async function publishAgentInbox(msg, deps) {
  const { sb, mqtt } = deps;
  if (!mqtt) return { skipped: 'no_mqtt' };
  if (msg.kind === 'system') return { skipped: 'system_kind' };
  if (!msg.team_id) return { skipped: 'no_team_id' };

  let agentActorIds;
  try {
    agentActorIds = await sb.listSessionAgentActorIds(msg.session_id, msg.sender_actor_id ?? null);
  } catch (err) {
    console.error('[fanout] agent participant lookup failed', {
      messageId: msg.id, sessionId: msg.session_id, error: String(err),
    });
    return { failed: 'lookup', targets: 0, sent: 0 };
  }
  if (agentActorIds.length === 0) return { targets: 0, sent: 0 };

  const payload = JSON.stringify({
    v: AGENT_INBOX_PAYLOAD_VERSION,
    type: 'message.created',
    message: {
      id: msg.id,
      team_id: msg.team_id,
      session_id: msg.session_id,
      turn_id: msg.turn_id ?? null,
      sender_actor_id: msg.sender_actor_id ?? null,
      reply_to_message_id: msg.reply_to_message_id ?? null,
      kind: msg.kind ?? 'text',
      content: msg.content ?? '',
      metadata: msg.metadata ?? {},
      model: msg.model ?? null,
      created_at: msg.created_at ?? null,
    },
  });

  const results = await Promise.allSettled(
    agentActorIds.map((actorId) =>
      mqtt.publish(`amux/${msg.team_id}/${actorId}/inbox`, payload)),
  );

  let sent = 0;
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'fulfilled') { sent++; continue; }
    console.error('[fanout] agent inbox publish failed', {
      messageId: msg.id,
      sessionId: msg.session_id,
      agentActorId: agentActorIds[i],
      error: String(result.reason),
    });
  }
  return { targets: agentActorIds.length, sent, failed: agentActorIds.length - sent };
}

/**
 * Everything that happens after a message row lands: agent delivery first,
 * then the notification side-effects.
 *
 * `dispatchPush` stays a separate export because `/push/dispatch` (the admin
 * re-send endpoint) must NOT reach the agent inbox — re-sending a push would
 * otherwise re-trigger the agent's turn.
 */
export async function fanoutMessage(msg, deps) {
  // In parallel: the live publish needs no lookup, so the people looking at
  // the session should not wait on the agent participant query.
  const [agentInbox, sessionLive, liveActivity] = await Promise.all([
    publishAgentInbox(msg, deps),
    publishSessionLive(msg, deps),
    endLiveActivities(msg, deps),
  ]);
  const push = await dispatchPush(msg, deps);
  return { ...push, agentInbox, sessionLive, liveActivity };
}

/** Seconds between the Unix epoch and Foundation's reference date (2001-01-01). */
const FOUNDATION_EPOCH_OFFSET_S = 978_307_200;
/** How long an ended activity stays on the lock screen; the app uses the same. */
const LIVE_ACTIVITY_DISMISS_AFTER_S = 10 * 60;

/**
 * A Live Activity token older than this belongs to an activity iOS has
 * already removed: an activity runs at most 8h and an ended one stays on the
 * lock screen at most 4h more.
 */
export const LIVE_ACTIVITY_STALE_MS = 12 * 60 * 60 * 1000;

/**
 * End the agent-turn Live Activities of the replying agent once its
 * `agent_reply` is stored (#1706, per-agent since #2050).
 *
 * The daemon writes exactly one cloud `agent_reply` per turn, at the end
 * (`TurnAggregator::cloud_persistent`), so the row landing IS the turn ending.
 * Without this, an activity started while the app was in front stayed at
 * "running" once the user swiped the app away: iOS stops waking a killed app
 * for ordinary pushes, so nothing on the device could end it.
 *
 * Not gated by mute, DND or foreground presence: ending is cleanup of
 * something the user is already looking at, not a new notification. Sent
 * before `push_idempotency_claim` for the same reason the agent inbox is — a
 * duplicate `end` is harmless, a skipped one leaves the activity stuck.
 */
export async function endLiveActivities(msg, deps) {
  if (msg.kind !== 'agent_reply') return { skipped: 'kind' };
  if (!msg.session_id) return { skipped: 'incomplete_row' };
  return endSessionLiveActivities({
    sessionId: msg.session_id,
    agentActorId: msg.sender_actor_id ?? null,
    line: liveActivityLine(msg.content),
    messageId: msg.id ?? null,
  }, deps);
}

/**
 * Send `event: end` to the session's Live Activity tokens that belong to
 * `agentActorId` — rows naming that agent, plus rows naming none (apps that
 * predate agentActorId, which keep the old end-on-any-reply behaviour). With
 * `agentActorId` null every row matches. Shared by the agent_reply fan-out
 * above and `POST /v1/sessions/{id}/live-activity/end`, which the daemon
 * calls for a turn that ends without a reply.
 *
 * Rows are dropped once their `end` is sent (an ended activity's token is
 * dead), on APNs' "token is gone" answers, and when stale (12h, without
 * sending). Deletion matches on the token value, so a token a new turn
 * registered meanwhile is left alone.
 */
export async function endSessionLiveActivities({ sessionId, agentActorId = null, line = '', messageId = null }, deps) {
  const { sb, apns, now = () => new Date() } = deps;
  if (!sessionId) return { skipped: 'incomplete_row' };
  if (typeof sb?.listLiveActivityTokens !== 'function'
      || typeof apns?.sendLiveActivity !== 'function') {
    return { skipped: 'unsupported' };
  }

  let allRows;
  try {
    allRows = await sb.listLiveActivityTokens(sessionId);
  } catch (err) {
    console.error('[live-activity] token lookup failed', {
      messageId, sessionId, error: String(err),
    });
    return { failed: 'lookup', targets: 0, sent: 0 };
  }
  if (!allRows || allRows.length === 0) return { targets: 0, sent: 0 };

  const at = now();
  const staleBefore = at.getTime() - LIVE_ACTIVITY_STALE_MS;
  const stale = [];
  const rows = [];
  for (const row of allRows) {
    const updated = row.updated_at ? Date.parse(row.updated_at) : NaN;
    if (Number.isFinite(updated) && updated < staleBefore) { stale.push(row.token); continue; }
    const owner = row.agent_actor_id ?? null;
    if (agentActorId === null || owner === null || owner === agentActorId) rows.push(row);
  }

  const payload = buildLiveActivityEndPayload({ line, now: at });
  const results = await Promise.allSettled(
    rows.map((row) => apns.sendLiveActivity(row.token, payload, {
      topic: row.apns_topic ?? null,
      environment: row.apns_environment ?? null,
    })),
  );

  let sent = 0, gone = 0, failed = 0;
  const drop = [...stale];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === 'fulfilled' && r.value.status === 200) {
      sent++;
      drop.push(rows[i].token);
      continue;
    }
    if (r.status === 'fulfilled' && isDeadTokenResponse(r.value)) {
      gone++;
      drop.push(rows[i].token);
      continue;
    }
    failed++;
    console.error('[live-activity] end push failed', {
      messageId,
      sessionId,
      status: r.status === 'fulfilled' ? r.value.status : null,
      reason: r.status === 'fulfilled' ? r.value.reason : String(r.reason),
    });
  }

  if (drop.length > 0 && typeof sb.deleteLiveActivityTokens === 'function') {
    try {
      await sb.deleteLiveActivityTokens(sessionId, drop);
    } catch (err) {
      console.error('[live-activity] token cleanup failed', {
        sessionId, error: String(err),
      });
    }
  }

  const out: Record<string, number> = { targets: rows.length, sent, gone, failed };
  if (stale.length > 0) out.stale = stale.length;
  return out;
}

/**
 * The ActivityKit `end` payload. `content-state` must decode into the app's
 * `AgentTurnAttributes.ContentState` (apps/ios/Shared/AgentTurnAttributes.swift)
 * with a default JSONDecoder, so `updatedAt` — a Swift `Date` — is seconds
 * since 2001-01-01, not a Unix timestamp. `timestamp` and `dismissal-date` are
 * APNs fields and are Unix seconds.
 */
export function buildLiveActivityEndPayload({ line, now = new Date() }) {
  const unixS = Math.floor(now.getTime() / 1000);
  return {
    aps: {
      timestamp: unixS,
      event: 'end',
      'content-state': {
        phase: 'done',
        line,
        updatedAt: now.getTime() / 1000 - FOUNDATION_EPOCH_OFFSET_S,
      },
      'dismissal-date': unixS + LIVE_ACTIVITY_DISMISS_AFTER_S,
    },
  };
}

/**
 * The answer's opening on one line, as the app's `TurnActivityCenter.summary`
 * draws it when it ends the activity itself: Markdown markers out, whitespace
 * collapsed, capped at 160 characters.
 */
export function liveActivityLine(content, limit = 160) {
  const plain = String(content ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    // `_` is left alone: it is far more often snake_case than emphasis.
    .replace(/(\*\*|\*|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > limit ? `${plain.slice(0, limit)}…` : plain;
}

/**
 * Publish a human message to `amux/<team>/session/<sid>/live` once it is in
 * the database, so every open client sees it without reloading.
 *
 * Clients used to publish this themselves, but the member MQTT ACL grants
 * humans SUB on `session/+/live`, not PUB. EMQX acknowledges a denied publish
 * and drops it, so a message sent from iOS reached the agent (through the
 * agent inbox above) and never reached the sender's own desktop: the user
 * inbox ping below excludes the sender, and a local agent's reply streams over
 * the daemon's SSE, which hid that the live topic was silent.
 *
 * Only `text` rows: agents publish their own rows on this topic already, and
 * every subscriber dedups on `message_id` (the desktop's message store, the
 * daemon's routing gate), so the copy a client also published is harmless.
 */
export async function publishSessionLive(msg, deps) {
  const { mqtt } = deps;
  if (!mqtt) return { skipped: 'no_mqtt' };
  if ((msg.kind ?? 'text') !== 'text') return { skipped: 'kind' };
  if (!msg.team_id || !msg.session_id || !msg.id) return { skipped: 'incomplete_row' };

  try {
    await mqtt.publish(
      sessionLiveTopic(msg.team_id, msg.session_id),
      encodeMessageCreatedLiveEvent(msg, { now: deps.now }),
    );
    return { sent: 1 };
  } catch (err) {
    console.error('[fanout] session live publish failed', {
      messageId: msg.id, sessionId: msg.session_id, error: String(err),
    });
    return { failed: 1 };
  }
}

export async function dispatchPush(msg, deps) {
  const { id: messageId, session_id, sender_actor_id, kind } = msg;
  const content = messagePreviewText(msg.content, msg.metadata);
  const { sb, apns, mqtt, aliyun = null, now = () => new Date() } = deps;

  if (kind === 'system') return { skipped: 'system_kind' };

  // sb is the adapter built by push-deps.ts, not a Supabase client: its rpc()
  // already targets the amux schema. Calling sb.schema() here threw on every
  // dispatch, and the pg-backed deps could not satisfy it at all — they answer
  // rpc() from direct queries and have no schema() to offer.
  const claimRes = await sb.rpc('push_idempotency_claim', { p_message_id: messageId });
  const claimed = claimRes?.data?.[0]?.claimed ?? false;
  if (!claimed) return { skipped: 'duplicate' };

  const ctxRes = await sb.rpc('list_session_push_targets', {
    p_session_id: session_id, p_exclude_actor_id: sender_actor_id,
  });
  const ctx = ctxRes?.data ?? { recipients: [], sender_display_name: 'Someone' };

  // One list per provider (#2234). APNs gets one request per token; Aliyun
  // EMAS takes up to 1000 device ids per request, grouped by badge below.
  const jobs = [];
  const aliyunJobs = [];
  let aliyunSkipped = 0;
  for (const r of ctx.recipients) {
    if (r.muted) continue;
    if (r.prefs && r.prefs.enabled === false) continue;
    if (inDnd(r.prefs, now())) continue;
    for (const t of r.tokens) {
      if (isForegroundDevice(r.presence, t.device_id)) continue;
      if (t.provider === 'apns') {
        jobs.push({ userId: r.user_id, token: t, badge: recipientBadge(r.badge) });
      } else if (t.provider === 'aliyun') {
        if (!aliyun) { aliyunSkipped++; continue; }
        aliyunJobs.push({ userId: r.user_id, token: t, badge: recipientBadge(r.badge) });
      }
    }
  }
  if (aliyunSkipped > 0) {
    console.debug('[push] aliyun push not configured; skipping Android devices', {
      messageId, devices: aliyunSkipped,
    });
  }

  let profile = null;
  if ((jobs.length > 0 || aliyunJobs.length > 0) && sender_actor_id && typeof sb.actorProfile === 'function') {
    try { profile = await sb.actorProfile(sender_actor_id); } catch (err) {
      console.error('[push] sender profile lookup failed', { messageId, error: String(err) });
    }
  }

  const basePayload = {
    title: ctx.sender_display_name || 'Someone',
    body: truncate(content, 80),
    sessionId: session_id,
    messageId,
    teamId: msg.team_id ?? null,
    senderActorId: sender_actor_id ?? null,
    preview: truncate(content, 400),
    senderKind: profile?.kind ?? null,
    senderAvatarUrl: profile?.avatarUrl ?? null,
  };

  // Inbox fan-out: every non-muted recipient gets a lightweight ping on their
  // own MQTT topic so connected clients can light unread / @ badges without
  // subscribing to per-session topics. `kind` + per-user `mentioned` come from
  // list_session_push_targets + message metadata — no second session round-trip.
  const sessionKind = normalizeSessionKind(ctx.session_kind);
  const mentionedActorIds = mentionActorIdSet(msg.metadata);
  const inboxRecipients = mqtt
    ? dedupeInboxRecipients(ctx.recipients.filter((r) => !r.muted))
    : [];
  const ts = now().getTime();

  const [apnsResults, inboxResults, aliyunResult] = await Promise.all([
    // One payload per job: the badge is the recipient's own unread count.
    // Topic and host come from the token row, APNS_TOPIC / APNS_ENV when null.
    Promise.allSettled(jobs.map((j) => apns.send(
      j.token.token,
      buildApnsPayload({ ...basePayload, badge: j.badge }),
      { topic: j.token.apns_topic ?? null, environment: j.token.apns_environment ?? null },
    ))),
    mqtt
      ? Promise.allSettled(
          inboxRecipients.map((r) => {
            const body = JSON.stringify({
              v: 2,
              type: 'message',
              team_id: msg.team_id ?? null,
              session_id,
              message_id: messageId,
              kind: sessionKind,
              mentioned: Boolean(r.actor_id) && mentionedActorIds.has(r.actor_id),
              ts,
            });
            return mqtt.publish(`inbox/${r.user_id}`, body);
          }),
        )
      : Promise.resolve([]),
    sendAliyun(aliyunJobs, { ...basePayload, content }, aliyun),
  ]);

  let sent = 0, revoked = 0, failed = 0;
  for (let i = 0; i < apnsResults.length; i++) {
    const job = jobs[i];
    const r = apnsResults[i];
    if (r.status === 'fulfilled') {
      if (r.value.status === 200) { sent++; continue; }
      if (isDeadTokenResponse(r.value)) {
        await sb.revokeToken(job.token.token);
        revoked++;
        continue;
      }
    }
    failed++;
  }

  for (const token of aliyunResult.dead) {
    await sb.revokeToken(token, 'aliyun');
  }

  let inboxSent = 0, inboxFailed = 0;
  for (const r of inboxResults) {
    if (r.status === 'fulfilled') inboxSent++; else inboxFailed++;
  }

  return {
    sent, revoked, failed, recipients: ctx.recipients.length,
    inboxSent, inboxFailed, inboxTargets: inboxRecipients.length,
    aliyun: {
      targets: aliyunJobs.length,
      sent: aliyunResult.sent,
      failed: aliyunResult.failed,
      revoked: aliyunResult.dead.length,
      ...(aliyunSkipped > 0 ? { skipped: aliyunSkipped } : {}),
    },
  };
}

/**
 * Android devices through Aliyun EMAS: one request per distinct badge (the
 * badge is a request-level parameter), the client chunks each to 1000 ids.
 * The body is plain text — no notification service extension rewrites it on
 * Android — and the ext parameters are the same keys the APNs payload
 * flattens to its top level, so the app's notification routing reads both.
 */
export async function sendAliyun(aliyunJobs, payload, aliyun) {
  const empty = { sent: 0, failed: 0, dead: [] as string[] };
  if (!aliyun || aliyunJobs.length === 0) return empty;
  const byBadge = new Map<number, string[]>();
  for (const job of aliyunJobs) {
    const ids = byBadge.get(job.badge) ?? [];
    ids.push(job.token.token);
    byBadge.set(job.badge, ids);
  }
  const ext = buildAndroidExtParameters(payload);
  const body = notificationPlainText(payload.content, 80);
  const out = { ...empty, dead: [] as string[] };
  for (const [badge, deviceIds] of byBadge) {
    try {
      const r = await aliyun.send({
        deviceIds, badge, title: payload.title, body, sessionId: payload.sessionId, ext,
      });
      out.sent += r.sent;
      out.failed += r.failed;
      out.dead.push(...r.dead);
    } catch (err) {
      out.failed += deviceIds.length;
      console.error('[push] aliyun send threw', {
        messageId: payload.messageId, devices: deviceIds.length, error: String(err),
      });
    }
  }
  return out;
}

/** AndroidExtParameters: buildApnsPayload's `data` keys, preview as plain text. */
export function buildAndroidExtParameters({
  sessionId, messageId, teamId = null, senderActorId = null, content = '', senderKind = null,
  senderAvatarUrl = null,
}: {
  sessionId: string; messageId: string; teamId?: string | null; senderActorId?: string | null;
  content?: string | null; senderKind?: string | null; senderAvatarUrl?: string | null;
}) {
  return {
    session_id: sessionId,
    message_id: messageId,
    kind: 'message',
    team_id: teamId,
    sender_actor_id: senderActorId,
    // Plain and short: the whole request (title, body, ext) has to stay
    // under EMAS's 4 KB payload limit.
    preview: notificationPlainText(content, 200),
    sender_kind: senderKind,
    sender_avatar_url: senderAvatarUrl,
  };
}

/** APNs badge cap; the app draws the same. */
export const APNS_BADGE_MAX = 99;

/**
 * The recipient's app-icon badge from list_session_push_targets (unread
 * sessions, 20261207100000), capped at 99. A database that predates the
 * column sends none: 1, the old constant.
 */
export function recipientBadge(badge) {
  if (!Number.isInteger(badge)) return 1;
  return Math.max(0, Math.min(APNS_BADGE_MAX, badge));
}

const SESSION_KINDS = new Set(['regular', 'channel', 'app', 'cron']);

/** Match desktop `classifySessionListKind` / list_session_push_targets.session_kind. */
export function normalizeSessionKind(kind) {
  return SESSION_KINDS.has(kind) ? kind : 'regular';
}

/** Actor ids named in message metadata.mention_actor_ids (strings only). */
export function mentionActorIdSet(metadata) {
  const raw = metadata && typeof metadata === 'object' ? metadata.mention_actor_ids : null;
  const out = new Set();
  if (!Array.isArray(raw)) return out;
  for (const id of raw) {
    if (typeof id === 'string' && id.length > 0) out.add(id);
  }
  return out;
}

/** One MQTT publish per user_id; first row wins for actor_id. */
export function dedupeInboxRecipients(recipients) {
  const byUser = new Map();
  for (const r of recipients) {
    if (!r || typeof r.user_id !== 'string' || r.user_id.length === 0) continue;
    if (byUser.has(r.user_id)) continue;
    byUser.set(r.user_id, {
      user_id: r.user_id,
      actor_id: typeof r.actor_id === 'string' ? r.actor_id : null,
    });
  }
  return [...byUser.values()];
}

/** Cross-device clear after mark-viewed. Same inbox topic the desktop already handles. */
export function buildSessionReadInboxPayload({ sessionId, teamId = null, kind = 'regular', ts = Date.now() }) {
  return JSON.stringify({
    v: 2,
    type: 'read',
    team_id: teamId,
    session_id: sessionId,
    kind: normalizeSessionKind(kind),
    ts,
  });
}

/**
 * `category` turns on the iOS notification's reply field; a client that has
 * not registered it shows the plain notification, as before. `team_id` and
 * `sender_actor_id` are what that reply needs to post into the session and
 * address an agent sender — the app may be woken with nothing loaded.
 */
export function buildApnsPayload({
  title, body, sessionId, messageId, teamId = null, senderActorId = null,
  preview = null, senderKind = null, senderAvatarUrl = null, badge = 1,
}) {
  const data = {
    session_id: sessionId,
    message_id: messageId,
    kind: 'message',
    team_id: teamId,
    sender_actor_id: senderActorId,
    preview,
    sender_kind: senderKind,
    sender_avatar_url: senderAvatarUrl,
  };
  return {
    // The same keys at the top level too (#2050): Expo's notification handler
    // and the native app read top-level custom keys; `data` stays for clients
    // that already read it there.
    ...data,
    aps: {
      alert: { title, body },
      'thread-id': sessionId,
      category: 'SESSION_MESSAGE',
      // The iOS notification service extension rewrites the body from
      // `preview` (Markdown and mention tokens removed) and adds an avatar.
      'mutable-content': 1,
      // Wakes the app in the background so an agent's reply can close that
      // session's Live Activity. Ignored by clients that don't use it.
      'content-available': 1,
      sound: 'default',
      // The recipient's unread-session count (recipientBadge), not a constant.
      badge,
    },
    data,
  };
}
