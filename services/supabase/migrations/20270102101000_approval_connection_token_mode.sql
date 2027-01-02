-- Approval connections: a second kind, which signs a request instead of sending it.
--
-- A `forward` connection (every one so far) keeps the business system's
-- credential in the cloud, and the cloud sends the request. A `token`
-- connection keeps no credential. The cloud signs a short-lived token that
-- says who asked; the agent's machine sends the request with it, and the
-- business system checks the token against the connection's public key and
-- decides for itself whether that person may do it.
--
-- This file adds what a token connection stores; the next one adds the calls.
--
--   * One key pair per connection. The private key is sealed into the existing
--     secret_ciphertext column (under its own kind, so it cannot be opened as a
--     credential); the public half is kept in the clear for the admin to copy.
--   * One built-in action per token connection. A request waiting for approval
--     must point at an action, and approver roles hang off actions. The
--     built-in action gives a token connection both without changing either
--     table: the roles set on the connection are that action's `approve` roles.
--
-- The trigger functions run as the writer (SECURITY INVOKER). Only
-- service_role writes these tables, and it holds every privilege they use.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

alter table amux.approval_connections
  add column if not exists mode text not null default 'forward'
    check (mode in ('forward', 'token')),
  add column if not exists signing_key_id text,
  add column if not exists signing_public_key text;
comment on column amux.approval_connections.mode is
  'forward: the cloud holds the credential and sends the request. token: the cloud signs who asked, the agent''s machine sends.';
comment on column amux.approval_connections.signing_key_id is
  'Token connections only: goes into the token header as kid.';
comment on column amux.approval_connections.signing_public_key is
  'Token connections only: PEM, given to the business system. The private half is sealed in secret_ciphertext.';

alter table amux.approval_connections
  drop constraint if exists approval_connections_signing_key_check;
alter table amux.approval_connections
  add constraint approval_connections_signing_key_check check (
    (mode = 'forward' and signing_key_id is null and signing_public_key is null)
    or (
      mode = 'token'
      and signing_key_id is not null and signing_key_id ~ '^[A-Za-z0-9_-]{1,64}$'
      and signing_public_key is not null and signing_public_key ~ '^-----BEGIN PUBLIC KEY-----'
    )
  );

alter table amux.approval_actions
  add column if not exists builtin boolean not null default false;
comment on column amux.approval_actions.builtin is
  'The one action a token connection owns. Made with the connection, never edited as a rule.';
alter table amux.approval_actions
  drop constraint if exists approval_actions_builtin_is_api;
alter table amux.approval_actions
  add constraint approval_actions_builtin_is_api check (not builtin or kind = 'api');
create unique index if not exists approval_actions_builtin_connection_idx
  on amux.approval_actions (connection_id) where builtin;

-- The stored secret means different things in the two modes, so a connection
-- is one or the other for life.
create function amux.approval_connections_mode_fixed()
returns trigger language plpgsql
set search_path to 'public', 'amux' as $$
begin
  if new.mode is distinct from old.mode then
    raise exception 'a connection cannot change its mode' using errcode = '23514';
  end if;
  return new;
end;
$$;
drop trigger if exists approval_connections_mode_fixed on amux.approval_connections;
create trigger approval_connections_mode_fixed
  before update of mode on amux.approval_connections
  for each row execute function amux.approval_connections_mode_fixed();

-- A token connection always has its built-in action, and the action is named
-- after it: that name is what an approver sees on the request.
create function amux.approval_connections_builtin_action()
returns trigger language plpgsql
set search_path to 'public', 'amux' as $$
begin
  if new.mode <> 'token' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    insert into amux.approval_actions
      (team_id, code, name, kind, builtin, params_schema, connection_id,
       read_request, write_request, created_by, updated_by)
    values
      (new.team_id, 'connection.token_' || replace(new.id::text, '-', ''), new.name, 'api', true,
       '[]', new.id, '{}', '{"method":"*","path":"/*"}', new.created_by, new.created_by);
  elsif new.name is distinct from old.name then
    update amux.approval_actions
       set name = new.name, updated_by = new.updated_by, updated_at = now()
     where connection_id = new.id and builtin;
  end if;
  return new;
end;
$$;
drop trigger if exists approval_connections_builtin_action on amux.approval_connections;
create trigger approval_connections_builtin_action
  after insert or update of name on amux.approval_connections
  for each row execute function amux.approval_connections_builtin_action();

-- Rules and field-level actions describe requests the cloud sends with a
-- stored credential. A token connection has none, so it takes neither; and
-- only a token connection has a built-in action.
create function amux.approval_actions_fit_connection_mode()
returns trigger language plpgsql
set search_path to 'public', 'amux' as $$
declare
  v_mode text;
begin
  select c.mode into v_mode from amux.approval_connections c where c.id = new.connection_id;
  if v_mode = 'token' and not new.builtin then
    raise exception 'a token connection takes no rules or actions' using errcode = '23514';
  end if;
  if new.builtin and v_mode is distinct from 'token' then
    raise exception 'only a token connection has a built-in action' using errcode = '23514';
  end if;
  return new;
end;
$$;
drop trigger if exists approval_actions_fit_connection_mode on amux.approval_actions;
create trigger approval_actions_fit_connection_mode
  before insert or update of connection_id, builtin on amux.approval_actions
  for each row execute function amux.approval_actions_fit_connection_mode();

revoke all on function amux.approval_connections_mode_fixed() from public, anon, authenticated;
revoke all on function amux.approval_connections_builtin_action() from public, anon, authenticated;
revoke all on function amux.approval_actions_fit_connection_mode() from public, anon, authenticated;
