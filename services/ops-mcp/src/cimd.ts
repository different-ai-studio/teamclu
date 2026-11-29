import { ProxyAgent } from 'undici';

export const codexMetadataProxy = 'http://argocd-github-proxy.argocd.svc.cluster.local:7890';

export function createCimdFetch(proxyUrl: string, clientIds: readonly string[]) {
  const allowed = new Set(clientIds);
  const dispatcher = new ProxyAgent(proxyUrl);
  const fetchMetadata: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input));
    const method = init?.method ?? request?.method ?? 'GET';
    if (method.toUpperCase() !== 'GET' || url.origin !== 'https://chatgpt.com' ||
        url.username || url.password || !allowed.has(url.href)) {
      throw new Error('Codex metadata request denied');
    }
    // oidc-provider supplies its own dispatcher. Override it only for an exact approved client ID.
    const options = { ...init, dispatcher, redirect: 'error' as const };
    return fetch(input, options);
  };
  return { fetchMetadata, close: () => dispatcher.close() };
}
