-- Keep delivery rate limits and attempt counting in PostgreSQL so restarts
-- and multiple Cloud API instances cannot reset them.
create table amux.wecom_email_link_challenges (
  id uuid primary key default gen_random_uuid(),
  flow_id uuid not null references amux.wecom_email_link_flows(id) on delete cascade,
  email text not null,
  source_hash text not null check (source_hash ~ '^[a-f0-9]{64}$'),
  challenge_hash text not null check (challenge_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz not null,
  expires_at timestamptz not null,
  attempts_remaining smallint not null default 5 check (attempts_remaining between 0 and 5),
  used_at timestamptz
);
create index wecom_email_challenges_flow_idx on amux.wecom_email_link_challenges (flow_id, created_at desc);
create index wecom_email_challenges_address_idx on amux.wecom_email_link_challenges (email, created_at);
create index wecom_email_challenges_source_idx on amux.wecom_email_link_challenges (source_hash, created_at);

alter table amux.wecom_email_link_challenges enable row level security;
revoke all on amux.wecom_email_link_challenges from public, anon, authenticated, service_role;

create function amux.reserve_wecom_email_challenge(
  p_flow_id uuid, p_email text, p_challenge_hash text, p_source_hash text
)
returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_flow amux.wecom_email_link_flows%rowtype;
  v_now timestamptz;
  v_id uuid;
begin
  if p_email is null or p_email <> lower(btrim(p_email)) or length(p_email) > 254
     or p_email !~ '^[a-z0-9.!#$%&''*+/=?^_`{|}~-]+@[a-z0-9.-]+$'
     or split_part(p_email, '@', 2) in (
       'teamclu.wecom', 'teamclu.dingtalk', 'teamclu.feishu', 'teamclu.email', 'teamclu.mobile', 'teamclu.support'
     )
     or p_challenge_hash is null or p_challenge_hash !~ '^[a-f0-9]{64}$'
     or p_source_hash is null or p_source_hash !~ '^[a-f0-9]{64}$' then
    return null;
  end if;
  select f.* into v_flow from amux.wecom_email_link_flows f
   where f.id = p_flow_id and f.completed_at is null for update;
  if not found or v_flow.expires_at <= clock_timestamp() then
    return null;
  end if;

  if v_flow.purpose = 'link' then
    perform 1 from amux.sso_org_bindings b
     where b.provider = 'wecom' and b.tenant_id = v_flow.tenant_id
       and b.org_id = v_flow.org_id and b.created_at = v_flow.binding_created_at
     for share;
    if not found then return null; end if;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('wecom-email-otp:source:' || p_source_hash, 0));
  perform pg_advisory_xact_lock(hashtextextended('wecom-email-otp:address:' || p_email, 0));
  v_now := clock_timestamp();
  if v_flow.expires_at <= v_now or exists (
    select 1 from amux.wecom_email_link_challenges c
    where c.flow_id = p_flow_id and c.created_at > v_now - interval '60 seconds'
  ) or (
    select count(*) from amux.wecom_email_link_challenges c
    where c.email = p_email and c.created_at > v_now - interval '10 minutes'
  ) >= 5 or (
    select count(*) from amux.wecom_email_link_challenges c
    where c.source_hash = p_source_hash and c.created_at > v_now - interval '10 minutes'
  ) >= 20 then
    return null;
  end if;

  update amux.wecom_email_link_challenges set used_at = v_now
   where flow_id = p_flow_id and used_at is null;
  update amux.wecom_email_link_flows set verified_email = null, proof_hash = null, expected_user_id = null
   where id = p_flow_id;
  insert into amux.wecom_email_link_challenges (flow_id, email, source_hash, challenge_hash, created_at, expires_at)
  values (p_flow_id, p_email, p_source_hash, p_challenge_hash, v_now, least(v_flow.expires_at, v_now + interval '10 minutes'))
  returning id into v_id;
  return v_id;
end
$$;

create function amux.verify_wecom_email_challenge(
  p_flow_id uuid, p_challenge_id uuid, p_challenge_hash text, p_proof_hash text
)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  v_flow amux.wecom_email_link_flows%rowtype;
  v_challenge amux.wecom_email_link_challenges%rowtype;
  v_now timestamptz;
begin
  if p_proof_hash is null or p_proof_hash !~ '^[a-f0-9]{64}$' then return false; end if;

  select f.* into v_flow from amux.wecom_email_link_flows f
   where f.id = p_flow_id and f.completed_at is null for update;
  if not found or v_flow.expires_at <= clock_timestamp() then return false; end if;

  if v_flow.purpose = 'link' then
    perform 1 from amux.sso_org_bindings b
     where b.provider = 'wecom' and b.tenant_id = v_flow.tenant_id
       and b.org_id = v_flow.org_id and b.created_at = v_flow.binding_created_at
     for share;
    if not found then return false; end if;
  end if;

  select c.* into v_challenge from amux.wecom_email_link_challenges c
   where c.id = p_challenge_id and c.flow_id = p_flow_id for update;
  v_now := clock_timestamp();
  if not found or v_flow.expires_at <= v_now or v_challenge.expires_at <= v_now
     or v_challenge.used_at is not null or v_challenge.attempts_remaining <= 0 then
    return false;
  end if;

  if v_challenge.challenge_hash is distinct from p_challenge_hash then
    update amux.wecom_email_link_challenges set attempts_remaining = attempts_remaining - 1
     where id = p_challenge_id;
    return false;
  end if;

  update amux.wecom_email_link_challenges set used_at = v_now where id = p_challenge_id;
  update amux.wecom_email_link_flows
     set verified_email = v_challenge.email, proof_hash = p_proof_hash, expected_user_id = null
   where id = p_flow_id;
  return true;
end
$$;

revoke all on function amux.reserve_wecom_email_challenge(uuid, text, text, text) from public, anon, authenticated;
revoke all on function amux.verify_wecom_email_challenge(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function amux.reserve_wecom_email_challenge(uuid, text, text, text) to service_role;
grant execute on function amux.verify_wecom_email_challenge(uuid, uuid, text, text) to service_role;
