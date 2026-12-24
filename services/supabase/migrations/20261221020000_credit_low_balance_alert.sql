-- Low-balance admin alert (#2656).
--
-- When a team's wallet crosses below the alert threshold, the gateway marks
-- one pending alert. FC delivers it to team owners and admins, then acks.
-- Top-up back to the threshold clears the flag so a later drop alerts again.
--
-- Threshold: team_credit_settings.low_balance_credits when an operator set
-- one; otherwise 1000 UI points (1000 * 100_000 stored credits). Existing
-- teams keep working: the new columns default to "not alerted", and a team
-- that is already below the threshold is not retroactively notified until it
-- recovers and crosses again.

alter table amux.team_credit_balance
  add column if not exists low_balance_alerted boolean not null default false,
  add column if not exists low_balance_alert_pending boolean not null default false,
  add column if not exists low_balance_alert_claimed_at timestamptz;

comment on column amux.team_credit_balance.low_balance_alerted is
  'True while this wallet is inside a low-balance episode that has already been claimed for notification.';
comment on column amux.team_credit_balance.low_balance_alert_pending is
  'True when FC still needs to deliver the admin alert for the current episode.';
comment on column amux.team_credit_balance.low_balance_alert_claimed_at is
  'Lease timestamp so two FC replicas cannot deliver the same pending alert.';

create index if not exists team_credit_balance_low_alert_pending_idx
  on amux.team_credit_balance (updated_at)
  where low_balance_alert_pending;

-- Owners and admins of the team's org who also have a member actor on the
-- team. Finance and ordinary members are excluded: topping up is an owner
-- action, and the issue asks for Team Owner / Admin only.
create or replace function amux.team_owner_admin_user_ids(p_team_id uuid)
returns table (user_id uuid)
language sql
stable
security definer
set search_path = amux, public
as $$
  select distinct a.user_id
    from amux.teams t
    join amux.actors a
      on a.team_id = t.id
     and a.actor_type = 'member'
     and a.user_id is not null
    join amux.org_roles_users ru
      on ru.user_id = a.user_id
     and ru.org_id = t.oid
     and ru.status = 'active'
     and (ru.expires_at is null or ru.expires_at > now())
    join public.roles r
      on r.id = ru.role_id
     and r.status = 'active'
   where t.id = p_team_id
     and r.code in ('owner', 'admin');
$$;

comment on function amux.team_owner_admin_user_ids(uuid) is
  'User ids of team owners and admins, for the low-balance admin alert. service_role only.';

revoke all on function amux.team_owner_admin_user_ids(uuid) from public, anon, authenticated;
grant execute on function amux.team_owner_admin_user_ids(uuid) to service_role;
