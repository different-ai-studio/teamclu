import { ProxyAgent } from 'undici';

export function createOutbound(proxyUrl: string, cimdClientIds: string[]) {
  const dispatcher = new ProxyAgent(proxyUrl);
  const clientIds = new Set(cimdClientIds);
  const wecomPaths = new Set(['/cgi-bin/gettoken', '/cgi-bin/auth/getuserinfo']);

  function restrictedFetch(allows: (url: URL) => boolean): typeof fetch {
    return async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const url = new URL(request?.url ?? String(input));
      const method = init?.method ?? request?.method ?? 'GET';
      if (method.toUpperCase() !== 'GET' || url.protocol !== 'https:' ||
          url.username || url.password || url.hash || !allows(url)) {
        throw new Error('outbound URL denied');
      }
      const options = { ...init, dispatcher, redirect: 'error' as const };
      return fetch(input, options);
    };
  }

  return {
    cimdFetch: restrictedFetch((url) => clientIds.has(url.href)),
    wecomFetch: restrictedFetch((url) => url.origin === 'https://qyapi.weixin.qq.com' && wecomPaths.has(url.pathname)),
    close: () => dispatcher.close(),
  };
}
