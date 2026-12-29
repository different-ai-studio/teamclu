create function pg_temp.grant_route(v integer,request_key text,callers uuid[],enabled boolean default true,
 who uuid default '00000000-0000-0010-0000-000000000201',target uuid default '00000000-0000-0010-0000-000000000012')
returns jsonb language sql as $$
 select amux.app_api_default_put_route(who,'00000000-0000-0010-0000-000000000101',target,md5(target::text)::uuid,v,
 jsonb_build_object('method','GET','path','/internal/api/v1/items','callerAppIds',callers,'enabled',enabled),request_key,
 case when enabled then (select jsonb_object_agg(c,'synthetic ciphertext') from unnest(callers) c) else '{}'::jsonb end);
$$;
