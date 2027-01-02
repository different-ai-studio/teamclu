-- Approvals: each connection chooses how its tokens name a person.
-- docs/specs/2026-12-31-approval-token-connections.md
--
-- Until now a token named people by verified email only, and members who sign
-- in with WeCom or a phone number often have none. A connection now picks one:
--
--   email    the verified email, as before (the default)
--   user_id  the platform user id, the value apps receive in X-Teamclu-User-Id
--
-- The call record and the request keep the mode they were made under, so a
-- request is never carried out under another kind of identity than the one
-- the business system saw when it held the request.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

alter table amux.approval_connections
  add column if not exists identity_mode text not null default 'email'
    check (identity_mode in ('email', 'user_id'));
comment on column amux.approval_connections.identity_mode is
  'What requester and approver hold in a token: email (verified) or user_id (platform user id).';

alter table amux.approval_token_calls
  add column if not exists identity_mode text not null default 'email'
    check (identity_mode in ('email', 'user_id'));
comment on column amux.approval_token_calls.identity_mode is
  'The identity mode this token was signed with.';

alter table amux.approval_requests
  add column if not exists identity_mode text not null default 'email'
    check (identity_mode in ('email', 'user_id'));
comment on column amux.approval_requests.identity_mode is
  'The identity mode of the token this request was held on.';
