-- Android push via Aliyun EMAS (20261207200000): provider 'aliyun' on
-- device_push_tokens, and register_current_user_push_token's provider rules.

begin;

select plan(11);

insert into auth.users (id, email) values
  ('96800000-0000-0000-0000-000000000011', 'aliyun-a@example.com'),
  ('96800000-0000-0000-0000-000000000012', 'aliyun-b@example.com');

-- ── Table CHECK ──────────────────────────────────────────────────────────────
select lives_ok(
  $$insert into amux.device_push_tokens (user_id, device_id, platform, provider, token)
    values ('96800000-0000-0000-0000-000000000012', 'direct', 'android', 'aliyun', 'emas-direct')$$,
  'the table accepts provider aliyun'
);
select throws_ok(
  $$insert into amux.device_push_tokens (user_id, device_id, platform, provider, token)
    values ('96800000-0000-0000-0000-000000000012', 'fcm', 'android', 'fcm', 't')$$,
  '23514', null,
  'the table still rejects an unknown provider'
);

-- ── register_current_user_push_token ─────────────────────────────────────────
set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '96800000-0000-0000-0000-000000000011';

select lives_ok(
  $$select amux.register_current_user_push_token(
      p_device_id => 'pixel', p_token => 'emas-device-1', p_platform => 'android',
      p_provider => 'aliyun', p_app_version => '1.0',
      p_apns_topic => 'com.teamclu', p_apns_environment => 'sandbox')$$,
  'A registers an EMAS deviceId (topic/environment sent along by mistake)'
);
select lives_ok(
  $$select amux.register_current_user_push_token(
      p_device_id => 'pixel', p_token => 'apns-on-same-install', p_platform => 'ios',
      p_provider => 'apns', p_apns_environment => 'production')$$,
  'the same device id may hold an apns row beside the aliyun one'
);
select throws_ok(
  $$select amux.register_current_user_push_token(
      p_device_id => 'pixel', p_token => 'x', p_platform => 'android', p_provider => 'fcm')$$,
  '22023', 'provider must be apns, jpush, tauri or aliyun',
  'an unknown provider is a validation error, not a CHECK violation'
);
select throws_ok(
  $$select amux.register_current_user_push_token(
      p_device_id => 'pixel', p_token => 'x', p_platform => 'ios', p_provider => 'aliyun')$$,
  '22023', 'provider aliyun requires platform android',
  'aliyun is Android-only'
);
select throws_ok(
  $$select amux.register_current_user_push_token(
      p_device_id => 'pixel', p_token => 'x', p_apns_environment => 'staging')$$,
  '22023', 'environment must be sandbox or production',
  'apns rows still validate the environment'
);

-- B signs in on the same phone with the same EMAS deviceId.
set local request.jwt.claim.sub = '96800000-0000-0000-0000-000000000012';
select lives_ok(
  $$select amux.register_current_user_push_token(
      p_device_id => 'pixel-b', p_token => 'emas-device-1', p_platform => 'android',
      p_provider => 'aliyun')$$,
  'B registers the same EMAS deviceId'
);

reset role;

select ok(
  (select apns_topic is null and apns_environment is null and platform = 'android'
     from amux.device_push_tokens
    where user_id = '96800000-0000-0000-0000-000000000011' and provider = 'aliyun'),
  'an aliyun row never stores APNs topic / environment'
);
select ok(
  (select revoked_at is not null from amux.device_push_tokens
    where user_id = '96800000-0000-0000-0000-000000000011' and provider = 'aliyun'),
  'A''s aliyun row is handed over (revoked) when B registers the same deviceId'
);
select ok(
  (select revoked_at is null from amux.device_push_tokens
    where user_id = '96800000-0000-0000-0000-000000000011' and provider = 'apns'),
  'the hand-over is per provider: A''s apns row is untouched'
);

select * from finish();
rollback;
