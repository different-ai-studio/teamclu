import { authorize, isDatabaseEnvironment, type OpsIdentity, type OpsPolicy } from './policy.js';

import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export interface QueryDatabase {
  unsafe(query: string, parameters?: (string | number)[]): PromiseLike<readonly Record<string, unknown>[]>;
}

export type Databases = Partial<Record<'isolated' | 'restricted_test' | 'prod', QueryDatabase>>;

const toolDefinitions: Readonly<Record<string, Tool>> = Object.freeze({
  list_teamclu_migrations: {
    name: 'list_teamclu_migrations',
    description: 'Read the TeamClu migration ledger. Results are bounded and contain filename and applied_at only.',
    inputSchema: { type: 'object', properties: {
      environment: { type: 'string', enum: ['isolated', 'restricted_test', 'prod'] },
      prefix: { type: 'string', maxLength: 64 },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    }, required: ['environment'], additionalProperties: false },
  },
  list_allowed_schema: {
    name: 'list_allowed_schema',
    description: 'List the allowed TeamClu ledger columns.',
    inputSchema: { type: 'object', properties: {
      environment: { type: 'string', enum: ['isolated', 'restricted_test', 'prod'] },
    }, required: ['environment'], additionalProperties: false },
  },
  get_service_health: {
    name: 'get_service_health',
    description: 'Read the shared MCP database health status, without credentials or internal endpoints.',
    inputSchema: { type: 'object', properties: {
      environment: { type: 'string', enum: ['isolated', 'restricted_test', 'prod'] },
    }, required: ['environment'], additionalProperties: false },
  },
});

export function listTools(identity: OpsIdentity, environments: string[], policy: OpsPolicy): Tool[] {
  return Object.values(toolDefinitions).flatMap((tool) => {
    const allowed = environments.filter((env) => authorize(identity, tool.name, env, policy));
    if (!allowed.length) return [];
    return [{
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: { ...tool.inputSchema.properties, environment: { type: 'string', enum: allowed } },
      },
    }];
  });
}

export async function callTool(identity: OpsIdentity, name: string, args: Record<string, unknown> | undefined,
  policy: OpsPolicy, databases: Databases) {
  const environment = args?.environment;
  if (!isDatabaseEnvironment(environment) || !authorize(identity, name, environment, policy)) throw new Error('forbidden');
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some((key) => !Object.hasOwn(toolDefinitions[name].inputSchema.properties ?? {}, key))) {
    throw new Error('invalid_arguments');
  }
  const db = databases[environment];
  if (!db) throw new Error('environment_unavailable');
  if (name === 'list_teamclu_migrations') {
    const prefix = args.prefix ?? '';
    const limit = args.limit ?? 50;
    if (typeof prefix !== 'string' || !/^[A-Za-z0-9_-]{0,64}$/.test(prefix) ||
        typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid_arguments');
    const rows = await db.unsafe(
      'SELECT filename, applied_at FROM _selfhost.schema_migrations WHERE left(filename, length($1)) = $1 ORDER BY applied_at DESC, filename DESC LIMIT $2',
      [prefix, limit],
    );
    return rows.map((row) => ({ filename: row.filename, applied_at: row.applied_at }));
  }
  if (name === 'list_allowed_schema') {
    const columns = await db.unsafe(
      "SELECT attname AS name, format_type(atttypid, atttypmod) AS data_type, attnotnull AS not_null FROM pg_attribute WHERE attrelid = '_selfhost.schema_migrations'::regclass AND attnum > 0 AND NOT attisdropped AND attname IN ('filename', 'applied_at') ORDER BY attnum",
    );
    return { schema: '_selfhost', table: 'schema_migrations', columns: columns.map(
      (column) => ({ name: column.name, data_type: column.data_type, not_null: column.not_null }),
    ) };
  }
  await db.unsafe('SELECT 1');
  return { database: 'ok' };
}
