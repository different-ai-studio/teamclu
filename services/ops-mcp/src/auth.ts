export interface ResourceConfig {
  resource: string;
  issuer: string;
}

export function resourceMetadata(config: ResourceConfig) {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: ['ops:read'],
    bearer_methods_supported: ['header'],
  };
}

export function challenge(config: ResourceConfig) {
  return `Bearer resource_metadata="${config.issuer}/.well-known/oauth-protected-resource/mcp", scope="ops:read"`;
}
