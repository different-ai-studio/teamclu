create or replace function amux.actor_user_contact(p_user_id uuid)
returns table (email text, phone text)
language sql
stable
security definer
set search_path = ''
as $func$
  select case
           when lower(u.email::text) in (
             u.id::text || '@teamclu.wecom',
             u.id::text || '@teamclu.dingtalk',
             u.id::text || '@teamclu.feishu'
           ) then null
           else u.email::text
         end,
         nullif(u.phone, '')::text
  from auth.users u
  where u.id = p_user_id
    and exists (
      select 1
      from amux.actors them
      join amux.actors me on me.team_id = them.team_id
      where them.user_id = p_user_id
        and me.user_id = auth.uid()
    )
$func$;

comment on function amux.actor_user_contact(uuid) is
  'Returns contact email and phone to callers sharing a team with the user. Auth email addresses minted by ensure_sso_identity are internal login identifiers and are omitted from contact results.';
