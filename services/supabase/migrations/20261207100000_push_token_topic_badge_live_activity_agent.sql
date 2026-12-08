-- Push hardening for #2050: per-token APNs topic/environment, token hand-over
-- between accounts, a real app-icon badge, and per-agent Live Activities.
--
-- 1. amux.device_push_tokens gains `apns_topic` / `apns_environment`. The
--    native iOS app (com.teamclu.mobile) and the Expo app (com.teamclu) share
--    one FC, and a debug build's token only works on the sandbox host, so one
--    global APNS_TOPIC / APNS_ENV cannot serve every row. NULL = "use FC's
--    APNS_TOPIC / APNS_ENV", which is what every row written before this means.
--
-- 2. amux.register_current_user_push_token — the registration write. It has to
--    revoke OTHER users' active rows holding the same token (one phone, a new
--    account signed in: the old account would otherwise keep receiving this
--    phone's pushes), and the owner-only RLS policy hides those rows from the
--    caller's token. So it is SECURITY DEFINER, pinned to auth.uid(). It also
--    clears revoked_at on the caller's own row: the old plain upsert left a
--    row FC had revoked (410) revoked forever, even after a fresh register.
--
-- 3. amux.list_session_push_targets: each token carries its topic/environment,
--    and each recipient a `badge` — the number the app icon should show.
--
-- 4. amux.live_activity_tokens gains `agent_actor_id` (the agent whose turn the
--    activity shows), the upsert takes it, and stale rows are pruned there.
--
-- 5. amux.is_session_participant_any_actor — "is the caller in this session
--    under any of their actors", for POST /v1/sessions/{id}/live-activity/end.
--    amux.is_session_participant resolves the caller to ONE actor
--    (current_actor_id(): the oldest), which is wrong for a daemon account
--    hosting agents in more than one team.

-- ─── 1. device_push_tokens: topic + environment ─────────────────────────────

ALTER TABLE amux.device_push_tokens
  ADD COLUMN IF NOT EXISTS apns_topic text,
  ADD COLUMN IF NOT EXISTS apns_environment text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'device_push_tokens_apns_environment_check'
       AND conrelid = 'amux.device_push_tokens'::regclass
  ) THEN
    ALTER TABLE amux.device_push_tokens
      ADD CONSTRAINT device_push_tokens_apns_environment_check
      CHECK (apns_environment IS NULL OR apns_environment IN ('sandbox', 'production'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'device_push_tokens_apns_topic_check'
       AND conrelid = 'amux.device_push_tokens'::regclass
  ) THEN
    -- A bundle id: letters, digits, '-' and '.'. Bounded to keep junk out of
    -- an HTTP header FC sends verbatim.
    ALTER TABLE amux.device_push_tokens
      ADD CONSTRAINT device_push_tokens_apns_topic_check
      CHECK (apns_topic IS NULL
             OR (length(apns_topic) BETWEEN 1 AND 255 AND apns_topic ~ '^[A-Za-z0-9.-]+$'));
  END IF;
END
$$;

COMMENT ON COLUMN amux.device_push_tokens.apns_topic IS
  'APNs topic (the app bundle id) this token belongs to; NULL = FC''s APNS_TOPIC.';
COMMENT ON COLUMN amux.device_push_tokens.apns_environment IS
  'APNs host the token belongs to: sandbox (debug / dev-client builds) or production; NULL = FC''s APNS_ENV.';

-- Revoking by token value (registration hand-over above, FC's dead-token
-- cleanup) otherwise scans the table.
CREATE INDEX IF NOT EXISTS device_push_tokens_token_active_idx
  ON amux.device_push_tokens USING btree (token)
  WHERE revoked_at IS NULL;

-- ─── 2. register_current_user_push_token ─────────────────────────────────────

CREATE OR REPLACE FUNCTION amux.register_current_user_push_token(
  p_device_id text,
  p_token text,
  p_platform text DEFAULT 'ios',
  p_provider text DEFAULT 'apns',
  p_app_version text DEFAULT NULL,
  p_apns_topic text DEFAULT NULL,
  p_apns_environment text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'amux', 'public', 'auth'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'register_current_user_push_token requires authentication'
      USING ERRCODE = '42501';
  END IF;

  IF p_device_id IS NULL OR length(p_device_id) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'deviceId is required' USING ERRCODE = '22023';
  END IF;

  IF p_token IS NULL OR length(p_token) NOT BETWEEN 1 AND 4096 THEN
    RAISE EXCEPTION 'token is required' USING ERRCODE = '22023';
  END IF;

  IF p_apns_environment IS NOT NULL AND p_apns_environment NOT IN ('sandbox', 'production') THEN
    RAISE EXCEPTION 'environment must be sandbox or production' USING ERRCODE = '22023';
  END IF;

  IF p_apns_topic IS NOT NULL
     AND (length(p_apns_topic) NOT BETWEEN 1 AND 255 OR p_apns_topic !~ '^[A-Za-z0-9.-]+$') THEN
    RAISE EXCEPTION 'topic must be a bundle id' USING ERRCODE = '22023';
  END IF;

  -- A token identifies one app install. Any other active row holding it —
  -- another account signed in on this phone before, or this account under a
  -- device id the app has since replaced — would get this phone's pushes too.
  UPDATE amux.device_push_tokens
     SET revoked_at = now()
   WHERE token = p_token
     AND provider = coalesce(p_provider, 'apns')
     AND revoked_at IS NULL
     AND NOT (user_id = v_user_id AND device_id = p_device_id);

  INSERT INTO amux.device_push_tokens (
    user_id, device_id, platform, provider, token, app_version,
    apns_topic, apns_environment, last_seen_at, revoked_at
  ) VALUES (
    v_user_id, p_device_id, coalesce(p_platform, 'ios'), coalesce(p_provider, 'apns'),
    p_token, p_app_version, p_apns_topic, p_apns_environment, now(), NULL
  )
  ON CONFLICT (user_id, device_id, provider) DO UPDATE SET
    platform = excluded.platform,
    token = excluded.token,
    app_version = excluded.app_version,
    apns_topic = excluded.apns_topic,
    apns_environment = excluded.apns_environment,
    last_seen_at = now(),
    revoked_at = NULL;
END;
$function$;

REVOKE ALL ON FUNCTION amux.register_current_user_push_token(text, text, text, text, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION amux.register_current_user_push_token(text, text, text, text, text, text, text)
  TO authenticated, service_role;

-- ─── 3. list_session_push_targets: token topic/env + recipient badge ─────────
-- 20261107000000's body plus:
--   tokens[].apns_topic / apns_environment
--   recipients[].badge — what the app icon shows, matching the iOS app's own
--     count (AMUXCore AppIconBadge.unreadCount): the number of the
--     recipient's sessions in this team that read as unread, archived, child
--     and cron sessions left out, mutes NOT left out. "Unread" is the list
--     RPCs' unread_count > 0: a message after the read marker that the reader
--     did not send and that is not a system row. Capped at 99.
--
-- Cost. One dispatch = one call. The badge is computed only for recipients
-- who will actually get an APNs push (not muted, at least one active token).
-- Per recipient it walks idx_session_participants_actor_id, probes the
-- session by pk and the read marker by its unique (actor_id, session_id)
-- index, and only for sessions whose last_message_at is past the marker runs
-- one EXISTS on messages_session_created_idx. LIMIT 99 stops it early.

CREATE OR REPLACE FUNCTION amux.list_session_push_targets(
  p_session_id uuid,
  p_exclude_actor_id uuid
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  WITH sender AS (
    SELECT coalesce(display_name, 'Someone') AS display_name
      FROM amux.actors WHERE id = p_exclude_actor_id
  ),
  recipients AS (
    SELECT
      a.user_id,
      a.id AS actor_id,
      coalesce(
        (SELECT jsonb_agg(jsonb_build_object(
            'provider', dpt.provider,
            'token',    dpt.token,
            'device_id', dpt.device_id,
            'apns_topic', dpt.apns_topic,
            'apns_environment', dpt.apns_environment))
           FROM amux.device_push_tokens dpt
          WHERE dpt.user_id = a.user_id
            AND dpt.revoked_at IS NULL),
        '[]'::jsonb
      ) AS tokens,
      coalesce(
        (SELECT to_jsonb(np)
           FROM amux.notification_prefs np
          WHERE np.user_id = a.user_id),
        jsonb_build_object('enabled', true)
      ) AS prefs,
      coalesce(
        (SELECT jsonb_agg(jsonb_build_object(
            'device_id',        cp.device_id,
            'foreground_until', cp.foreground_until))
           FROM amux.client_presence cp
          WHERE cp.user_id = a.user_id
            AND cp.foreground_until > now()),
        '[]'::jsonb
      ) AS presence,
      EXISTS(
        SELECT 1 FROM amux.session_mutes sm
         WHERE sm.user_id = a.user_id
           AND sm.session_id = p_session_id
      ) AS muted
    FROM amux.session_participants sp
    JOIN amux.actors a ON a.id = sp.actor_id
    WHERE sp.session_id = p_session_id
      AND sp.actor_id <> p_exclude_actor_id
      AND a.user_id IS NOT NULL
      AND a.actor_type = 'member'
  ),
  badged AS (
    SELECT
      r.*,
      CASE
        WHEN r.muted OR jsonb_array_length(r.tokens) = 0 THEN 0
        ELSE (
          SELECT count(*)::integer
            FROM (
              SELECT 1
                FROM amux.session_participants bsp
                JOIN amux.sessions bs ON bs.id = bsp.session_id
                LEFT JOIN amux.session_read_markers srm
                  ON srm.actor_id = bsp.actor_id
                 AND srm.session_id = bsp.session_id
               WHERE bsp.actor_id = r.actor_id
                 AND bs.archived_at IS NULL
                 AND bs.parent_session_id IS NULL
                 AND coalesce(bs.source, 'user') <> 'cron'
                 AND bs.last_message_at IS NOT NULL
                 AND bs.last_message_at > coalesce(srm.last_read_at, '-infinity'::timestamptz)
                 AND EXISTS (
                   SELECT 1
                     FROM amux.messages m
                    WHERE m.session_id = bs.id
                      AND m.created_at > coalesce(srm.last_read_at, '-infinity'::timestamptz)
                      AND m.sender_actor_id IS DISTINCT FROM bsp.actor_id
                      AND m.kind IS DISTINCT FROM 'system'
                 )
               LIMIT 99
            ) unread_sessions
        )
      END AS badge
    FROM recipients r
  ),
  session_kind AS (
    SELECT CASE
      WHEN s.source = 'cron' THEN 'cron'
      WHEN s.source = 'gateway' THEN 'channel'
      WHEN s.app_id IS NOT NULL THEN 'app'
      ELSE 'regular'
    END AS kind
    FROM amux.sessions s
    WHERE s.id = p_session_id
  )
  SELECT jsonb_build_object(
    'sender_display_name', coalesce((SELECT display_name FROM sender), 'Someone'),
    'session_kind', coalesce((SELECT kind FROM session_kind), 'regular'),
    'recipients', coalesce(
       (SELECT jsonb_agg(to_jsonb(b)) FROM badged b),
       '[]'::jsonb)
  );
$function$;

REVOKE ALL ON FUNCTION amux.list_session_push_targets(uuid, uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION amux.list_session_push_targets(uuid, uuid) TO service_role;

-- ─── 4. live_activity_tokens: agent_actor_id + pruning ───────────────────────

ALTER TABLE amux.live_activity_tokens
  ADD COLUMN IF NOT EXISTS agent_actor_id uuid;

COMMENT ON COLUMN amux.live_activity_tokens.agent_actor_id IS
  'The agent whose turn this activity shows. FC ends it only when that agent''s turn ends; '
  'NULL (older apps) = ended by any agent_reply in the session.';

-- The upsert gains a trailing optional parameter. Adding it with CREATE OR
-- REPLACE would leave the 3-argument version beside it, and a call naming the
-- three old arguments would then be ambiguous between the two — so the old
-- one is dropped. An FC that still sends three arguments matches the default.
DROP FUNCTION IF EXISTS amux.upsert_current_user_live_activity_token(uuid, text, text);

CREATE OR REPLACE FUNCTION amux.upsert_current_user_live_activity_token(
  p_session_id uuid,
  p_device_id text,
  p_token text,
  p_agent_actor_id uuid DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'amux', 'public', 'auth'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'upsert_current_user_live_activity_token requires authentication'
      USING ERRCODE = '42501';
  END IF;

  IF p_device_id IS NULL OR length(p_device_id) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'deviceId is required' USING ERRCODE = '22023';
  END IF;

  IF p_token IS NULL
     OR length(p_token) NOT BETWEEN 16 AND 512
     OR p_token !~ '^[0-9a-fA-F]+$' THEN
    RAISE EXCEPTION 'token must be a hex APNs token' USING ERRCODE = '22023';
  END IF;

  IF NOT amux.is_session_participant(p_session_id) THEN
    RAISE EXCEPTION 'session not found' USING ERRCODE = 'P0002';
  END IF;

  -- An activity lives at most 8h, plus up to 4h on the lock screen once
  -- ended: a token untouched for 12h belongs to an activity iOS has already
  -- removed. Pruned per session here so the table never grows unbounded
  -- from apps that were killed before they could DELETE.
  DELETE FROM amux.live_activity_tokens
   WHERE session_id = p_session_id
     AND updated_at < now() - interval '12 hours';

  INSERT INTO amux.live_activity_tokens (session_id, user_id, device_id, token, agent_actor_id)
  VALUES (p_session_id, auth.uid(), p_device_id, lower(p_token), p_agent_actor_id)
  ON CONFLICT (session_id, user_id, device_id)
  DO UPDATE SET token = excluded.token,
                agent_actor_id = excluded.agent_actor_id,
                updated_at = now();
END;
$function$;

REVOKE ALL ON FUNCTION amux.upsert_current_user_live_activity_token(uuid, text, text, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION amux.upsert_current_user_live_activity_token(uuid, text, text, uuid)
  TO authenticated, service_role;

-- ─── 5. is_session_participant_any_actor ─────────────────────────────────────

CREATE OR REPLACE FUNCTION amux.is_session_participant_any_actor(p_session_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'amux', 'public', 'auth'
AS $function$
  SELECT auth.uid() IS NOT NULL
     AND EXISTS (
       SELECT 1
         FROM amux.session_participants sp
         JOIN amux.actors a ON a.id = sp.actor_id
         JOIN amux.sessions s ON s.id = sp.session_id
        WHERE sp.session_id = p_session_id
          AND a.user_id = auth.uid()
          AND a.team_id = s.team_id
     );
$function$;

REVOKE ALL ON FUNCTION amux.is_session_participant_any_actor(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION amux.is_session_participant_any_actor(uuid)
  TO authenticated, service_role;
