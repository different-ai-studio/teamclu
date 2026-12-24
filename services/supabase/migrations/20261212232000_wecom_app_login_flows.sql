create table if not exists amux.wecom_app_login_flows (
  state text primary key,
  app_id uuid not null,
  org_id uuid not null,
  tenant_id text not null,
  origin text not null,
  next text not null,
  mode text not null check (mode in ('qr', 'silent')),
  browser_hash text not null,
  expires_at timestamptz not null,
  callback_at timestamptz,
  consumed_at timestamptz,
  handoff_hash text unique,
  user_id uuid
);

create index if not exists idx_wecom_app_login_flows_expiry
  on amux.wecom_app_login_flows (expires_at);

create table if not exists amux.wecom_app_login_spent_codes (
  id uuid primary key,
  expires_at timestamptz not null
);

create index if not exists idx_wecom_app_login_spent_codes_expiry
  on amux.wecom_app_login_spent_codes (expires_at);

alter table amux.wecom_app_login_flows enable row level security;
alter table amux.wecom_app_login_spent_codes enable row level security;
revoke all on amux.wecom_app_login_flows, amux.wecom_app_login_spent_codes from public, anon, authenticated;
grant select, insert, update, delete on amux.wecom_app_login_flows, amux.wecom_app_login_spent_codes to service_role;

create or replace function amux.consume_wecom_app_login_handoff(p_hash text, p_browser_hash text)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $function$
begin
  -- Check that the exact binding still exists, and hold it through the claim.
  perform 1
    from amux.sso_org_bindings b
    join amux.wecom_app_login_flows f on b.org_id = f.org_id and b.tenant_id = f.tenant_id
   where b.provider = 'wecom' and f.handoff_hash = p_hash and f.browser_hash = p_browser_hash
     and f.consumed_at is null and f.expires_at > now()
     for share of b;
  if not found then return false; end if;

  update amux.wecom_app_login_flows
     set consumed_at = now()
   where handoff_hash = p_hash and browser_hash = p_browser_hash
     and consumed_at is null and expires_at > now();
  return found;
end;
$function$;

revoke all on function amux.consume_wecom_app_login_handoff(text, text) from public, anon, authenticated;
grant execute on function amux.consume_wecom_app_login_handoff(text, text) to service_role;

create or replace function amux.consume_wecom_app_login_code(
  p_id uuid, p_expires_at timestamptz, p_org_id uuid, p_tenant_id text
)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $function$
begin
  perform 1
    from amux.sso_org_bindings
   where provider = 'wecom' and org_id = p_org_id and tenant_id = p_tenant_id
     for share;
  if not found then return false; end if;

  insert into amux.wecom_app_login_spent_codes (id, expires_at)
  values (p_id, p_expires_at)
  on conflict (id) do nothing;
  return found;
end;
$function$;

revoke all on function amux.consume_wecom_app_login_code(uuid, timestamptz, uuid, text) from public, anon, authenticated;
grant execute on function amux.consume_wecom_app_login_code(uuid, timestamptz, uuid, text) to service_role;
