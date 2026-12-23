-- Fresh volume only. Local Postgres superuser runs this through image initdb.
-- Password bytes remain in mounted files/server memory, never process arguments.
DO $$
BEGIN
  EXECUTE format('CREATE ROLE kong LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
    pg_read_file('/run/secrets/postgres-password'));
END $$;
CREATE DATABASE kong OWNER kong;
REVOKE ALL ON DATABASE kong FROM PUBLIC;
