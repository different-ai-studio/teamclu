-- Disable the separate MCP service connection and drain its sessions before applying.
-- This transaction should be run in the same database as the corresponding forward SQL.
REVOKE SELECT (filename, applied_at) ON TABLE _selfhost.schema_migrations FROM teamclu_mcp_reader;
REVOKE USAGE ON SCHEMA _selfhost FROM teamclu_mcp_reader;
DROP ROLE teamclu_mcp_reader;
