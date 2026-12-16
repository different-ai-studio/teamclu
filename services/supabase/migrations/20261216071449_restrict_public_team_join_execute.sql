-- Anonymous clients cannot self-join a public team. Align the RPC's EXECUTE
-- ACL with its existing authenticated-user guard in both environments.
revoke execute on function amux.join_public_team(uuid, uuid) from public, anon;
grant execute on function amux.join_public_team(uuid, uuid) to authenticated, service_role;
