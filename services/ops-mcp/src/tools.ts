import { authorize, type OpsIdentity, type OpsPolicy, type ToolRole } from './policy.js';

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

export interface StudioSession {
  listTools(): Promise<Tool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
}

export type WithStudio = <T>(use: (studio: StudioSession) => Promise<T>) => Promise<T>;

const blockedMigrationTool = 'apply_migration';

export type LocalTool = {
  definition: Tool;
  role: ToolRole;
  backend?: 'sls';
  call(args: Record<string, unknown>): CallToolResult | Promise<CallToolResult>;
};

const baseTools = new Map<string, LocalTool>([[
  'get_service_health',
  {
    definition: {
      name: 'get_service_health',
      description: 'Check that the ops MCP service is responding.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    role: 'maintainer',
    call(args) {
      if (Object.keys(args).length) throw new Error('invalid_arguments');
      return { content: [{ type: 'text', text: '{"status":"ok"}' }], structuredContent: { status: 'ok' } };
    },
  },
]]);

async function studioCatalog(studio: StudioSession, localTools: ReadonlyMap<string, LocalTool>) {
  const source = await studio.listTools();
  const catalog = new Map<string, { definition: Tool; upstreamName: string }>();
  const reserved = new Set([...localTools.keys(), ...source.map((tool) => tool.name)]);
  const upstreamNames = new Set<string>();
  for (const tool of source) {
    if (tool.name === blockedMigrationTool || (tool.name === 'execute_sql' && localTools.has('execute_sql'))) continue;
    let name = tool.name;
    if (upstreamNames.has(name)) throw new Error('invalid_studio_catalog');
    upstreamNames.add(name);
    if (localTools.has(name)) {
      do { name = `studio.${name}`; } while (reserved.has(name));
      reserved.add(name);
    }
    catalog.set(name, { definition: { ...tool, name }, upstreamName: tool.name });
  }
  return catalog;
}

export function createToolRouter(withStudio?: WithStudio, ...registered: (LocalTool | undefined)[]) {
  const localTools = new Map(baseTools);
  for (const tool of registered) {
    if (tool) localTools.set(tool.definition.name, tool);
  }
  return {
    async list(identity: OpsIdentity, policy: OpsPolicy, onStudioUnavailable: (error: unknown) => void = () => {}): Promise<Tool[]> {
      const local = [...localTools.values()]
        .filter((tool) => authorize(identity, tool.role, policy))
        .map((tool) => tool.definition);
      if (!withStudio || !authorize(identity, 'prod_ops', policy)) return local;
      try {
        return await withStudio(async (studio) => [
          ...local, ...[...(await studioCatalog(studio, localTools)).values()].map((tool) => tool.definition),
        ]);
      } catch (error) {
        onStudioUnavailable(error);
        return local;
      }
    },
    async call(identity: OpsIdentity, name: string, args: Record<string, unknown>, loadPolicy: () => Promise<OpsPolicy>,
      onRoute: (route: { tool: string; backend: 'local' | 'studio' | 'sls' }) => void = () => {}) {
      if (name === blockedMigrationTool) throw new Error('forbidden');
      const policy = await loadPolicy();
      const local = localTools.get(name);
      if (local) {
        onRoute({ tool: name, backend: local.backend ?? 'local' });
        if (!authorize(identity, local.role, policy)) throw new Error('forbidden');
        return { result: await local.call(args) };
      }
      if (!withStudio || !authorize(identity, 'prod_ops', policy)) throw new Error('forbidden');
      return withStudio(async (studio) => {
        const tool = (await studioCatalog(studio, localTools)).get(name);
        if (!tool || !authorize(identity, 'prod_ops', await loadPolicy())) throw new Error('forbidden');
        onRoute({ tool: name, backend: 'studio' });
        return { result: await studio.callTool(tool.upstreamName, args) };
      });
    },
  };
}
