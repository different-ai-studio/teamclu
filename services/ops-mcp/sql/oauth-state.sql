create schema if not exists ops_mcp_oauth;

create table if not exists ops_mcp_oauth.records (
  model text not null,
  id_hash text not null,
  payload jsonb not null,
  expires_at timestamptz not null,
  primary key (model, id_hash)
);

create index if not exists records_expires_at_idx
  on ops_mcp_oauth.records (expires_at);
create index if not exists records_model_uid_idx
  on ops_mcp_oauth.records (model, (payload ->> 'uid'));
create index if not exists records_model_user_code_idx
  on ops_mcp_oauth.records (model, (payload ->> 'userCode'));
create index if not exists records_model_grant_id_idx
  on ops_mcp_oauth.records (model, (payload ->> 'grantId'));

create table if not exists ops_mcp_oauth.wecom_states (
  state_hash text primary key,
  uid text not null,
  expires_at timestamptz not null
);

create index if not exists wecom_states_expires_at_idx
  on ops_mcp_oauth.wecom_states (expires_at);
