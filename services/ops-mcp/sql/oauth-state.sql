create schema if not exists ops_mcp;

create table if not exists ops_mcp.oauth_records (
  model text not null,
  id_hash text not null,
  payload jsonb not null,
  expires_at timestamptz not null,
  primary key (model, id_hash)
);

create index if not exists oauth_records_expires_at_idx
  on ops_mcp.oauth_records (expires_at);
create index if not exists oauth_records_model_uid_idx
  on ops_mcp.oauth_records (model, (payload ->> 'uid'));
create index if not exists oauth_records_model_user_code_idx
  on ops_mcp.oauth_records (model, (payload ->> 'userCode'));
create index if not exists oauth_records_model_grant_id_idx
  on ops_mcp.oauth_records (model, (payload ->> 'grantId'));

create table if not exists ops_mcp.oauth_wecom_states (
  state_hash text primary key,
  uid text not null,
  expires_at timestamptz not null
);

create index if not exists oauth_wecom_states_expires_at_idx
  on ops_mcp.oauth_wecom_states (expires_at);
