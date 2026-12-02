-- Live Activity push tokens (#1706, tracked in #2050).
--
-- iOS shows an agent turn as a Live Activity. The app drives it locally, but
-- once the user swipes the app away nothing wakes it again, so the activity
-- sat at "running" until it went stale. ActivityKit gives each activity its
-- own APNs push token; the app reports it here, and FC ends the activity with
-- an `apns-push-type: liveactivity` push when the turn's agent_reply lands.
--
-- One row per (session, user, device): a user can have the same session's
-- activity on an iPhone and an iPad. A token is only meaningful for the
-- activity that minted it, so the row is replaced when a new activity starts
-- and deleted when it ends (by the app, or by FC once it has sent `end`).
--
-- Access: RLS on, no policies. Clients go through the two SECURITY DEFINER
-- functions below, which pin the row to auth.uid() and check participation;
-- FC's push path reads and prunes with the service role.

CREATE TABLE IF NOT EXISTS amux.live_activity_tokens (
  session_id uuid NOT NULL REFERENCES amux.sessions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id text NOT NULL,
  token text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT live_activity_tokens_pkey PRIMARY KEY (session_id, user_id, device_id),
  CONSTRAINT live_activity_tokens_device_id_check
    CHECK (length(device_id) BETWEEN 1 AND 200),
  -- APNs tokens are hex; ActivityKit's are longer than device tokens (160
  -- hex chars today). The bound only keeps junk out. Length is checked apart
  -- from the pattern: Postgres regexes cap a repetition count at 255.
  CONSTRAINT live_activity_tokens_token_check
    CHECK (length(token) BETWEEN 16 AND 512 AND token ~ '^[0-9a-fA-F]+$')
);

COMMENT ON TABLE amux.live_activity_tokens IS
  'ActivityKit push tokens for agent-turn Live Activities, one per (session, user, device). '
  'Written via amux.upsert/delete_current_user_live_activity_token; read by FC with the service role.';

ALTER TABLE amux.live_activity_tokens ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE amux.live_activity_tokens FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE amux.live_activity_tokens TO service_role;

CREATE OR REPLACE FUNCTION amux.upsert_current_user_live_activity_token(
  p_session_id uuid,
  p_device_id text,
  p_token text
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

  -- is_session_participant also requires team membership, so one check
  -- covers "no such session", "not your team" and "not in this session".
  IF NOT amux.is_session_participant(p_session_id) THEN
    RAISE EXCEPTION 'session not found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO amux.live_activity_tokens (session_id, user_id, device_id, token)
  VALUES (p_session_id, auth.uid(), p_device_id, lower(p_token))
  ON CONFLICT (session_id, user_id, device_id)
  DO UPDATE SET token = excluded.token, updated_at = now();
END;
$function$;

-- p_token, when given, must still be the stored token: the app retires an
-- activity's token in the background, and by the time that DELETE lands the
-- next turn's activity may already have registered a fresh one for the same
-- device. Without the match the late DELETE would remove the new token.
CREATE OR REPLACE FUNCTION amux.delete_current_user_live_activity_token(
  p_session_id uuid,
  p_device_id text,
  p_token text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'amux', 'public', 'auth'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'delete_current_user_live_activity_token requires authentication'
      USING ERRCODE = '42501';
  END IF;

  -- Only ever the caller's own row; deleting nothing is not an error, so the
  -- app can retry an end it is unsure reached the server.
  DELETE FROM amux.live_activity_tokens
   WHERE session_id = p_session_id
     AND user_id = auth.uid()
     AND device_id = p_device_id
     AND (p_token IS NULL OR token = lower(p_token));
END;
$function$;

REVOKE ALL ON FUNCTION amux.upsert_current_user_live_activity_token(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION amux.upsert_current_user_live_activity_token(uuid, text, text)
  TO authenticated, service_role;

REVOKE ALL ON FUNCTION amux.delete_current_user_live_activity_token(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION amux.delete_current_user_live_activity_token(uuid, text, text)
  TO authenticated, service_role;
