-- App login resolves identities through PostgREST as service_role. Both
-- queries project one of these columns and filter on the other.
grant select (email, user_id) on public.email_users_links to service_role;
