-- Android push through Aliyun EMAS Mobile Push (#2234).
--
-- 1. amux.device_push_tokens.provider accepts 'aliyun'. The row's `token` is
--    the EMAS deviceId (CloudPushService.getDeviceId()), `platform` is
--    'android'. `jpush` has never had a writer; it stays for now.
--
-- 2. amux.register_current_user_push_token validates the provider itself (the
--    table CHECK alone answered a typo with a 500-ish 23514) and stores
--    apns_topic / apns_environment only for 'apns' rows: they name an APNs
--    host and bundle id, which mean nothing to EMAS. A client that sends them
--    for another provider gets them dropped, not rejected, so one shared
--    registration helper cannot break Android sign-in.
--
-- amux.list_session_push_targets already returns each token's provider, and
-- FC groups by it, so it is unchanged.

-- ─── 1. provider CHECK ───────────────────────────────────────────────────────

ALTER TABLE amux.device_push_tokens
  DROP CONSTRAINT IF EXISTS device_push_tokens_provider_check;

ALTER TABLE amux.device_push_tokens
  ADD CONSTRAINT device_push_tokens_provider_check
  CHECK (provider = ANY (ARRAY['apns'::text, 'jpush'::text, 'tauri'::text, 'aliyun'::text]));

COMMENT ON COLUMN amux.device_push_tokens.token IS
  'Provider device address: the APNs device token (apns) or the EMAS deviceId (aliyun).';

-- ─── 2. register_current_user_push_token ─────────────────────────────────────
-- 20261207100000's body plus the provider check and the apns-only route
-- columns. Same signature, so grants carry over; they are restated anyway.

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
  v_provider text := coalesce(p_provider, 'apns');
  v_topic text := p_apns_topic;
  v_environment text := p_apns_environment;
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

  IF v_provider NOT IN ('apns', 'jpush', 'tauri', 'aliyun') THEN
    RAISE EXCEPTION 'provider must be apns, jpush, tauri or aliyun' USING ERRCODE = '22023';
  END IF;

  IF v_provider = 'aliyun' AND coalesce(p_platform, 'ios') <> 'android' THEN
    RAISE EXCEPTION 'provider aliyun requires platform android' USING ERRCODE = '22023';
  END IF;

  -- Topic and environment route an APNs push; for any other provider they
  -- are dropped rather than validated.
  IF v_provider <> 'apns' THEN
    v_topic := NULL;
    v_environment := NULL;
  END IF;

  IF v_environment IS NOT NULL AND v_environment NOT IN ('sandbox', 'production') THEN
    RAISE EXCEPTION 'environment must be sandbox or production' USING ERRCODE = '22023';
  END IF;

  IF v_topic IS NOT NULL
     AND (length(v_topic) NOT BETWEEN 1 AND 255 OR v_topic !~ '^[A-Za-z0-9.-]+$') THEN
    RAISE EXCEPTION 'topic must be a bundle id' USING ERRCODE = '22023';
  END IF;

  -- A token identifies one app install. Any other active row holding it —
  -- another account signed in on this phone before, or this account under a
  -- device id the app has since replaced — would get this phone's pushes too.
  UPDATE amux.device_push_tokens
     SET revoked_at = now()
   WHERE token = p_token
     AND provider = v_provider
     AND revoked_at IS NULL
     AND NOT (user_id = v_user_id AND device_id = p_device_id);

  INSERT INTO amux.device_push_tokens (
    user_id, device_id, platform, provider, token, app_version,
    apns_topic, apns_environment, last_seen_at, revoked_at
  ) VALUES (
    v_user_id, p_device_id, coalesce(p_platform, 'ios'), v_provider,
    p_token, p_app_version, v_topic, v_environment, now(), NULL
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
