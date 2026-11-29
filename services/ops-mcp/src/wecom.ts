const server = 'https://qyapi.weixin.qq.com';

export interface WeComConfig {
  issuer: string;
  corpId: string;
  wecomAgentId: string;
  wecomSecret: string;
}

export function createWeCom(config: WeComConfig, fetchImpl: typeof fetch = fetch) {
  let access: { token: string; expires: number } | undefined;
  let pending: Promise<string> | undefined;
  async function request(path: string, params: Record<string, string>) {
    const url = new URL(path, server);
    url.search = new URLSearchParams(params).toString();
    const response = await fetchImpl(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('wecom_http_error');
    const body = await response.json();
    if (!body || typeof body !== 'object' || !('errcode' in body) || body.errcode !== 0) throw new Error('wecom_api_error');
    return body as Record<string, unknown>;
  }

  async function appToken() {
    if (access && access.expires > Date.now()) return access.token;
    pending ??= request('/cgi-bin/gettoken', {
      corpid: config.corpId,
      corpsecret: config.wecomSecret,
    }).then((body) => {
      if (typeof body.access_token !== 'string' || !body.access_token ||
          typeof body.expires_in !== 'number' || !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
        throw new Error('wecom_token_invalid');
      }
      access = {
        token: body.access_token,
        expires: Date.now() + Math.max(0, body.expires_in - 60) * 1000,
      };
      return access.token;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  return {
    loginUrl(state: string) {
      const url = new URL('https://login.work.weixin.qq.com/wwlogin/sso/login');
      url.search = new URLSearchParams({
        login_type: 'CorpApp', appid: config.corpId, agentid: config.wecomAgentId,
        redirect_uri: `${config.issuer}/oauth/wecom`, state,
      }).toString();
      return url.href;
    },
    async identify(code: string) {
      const body = await request('/cgi-bin/auth/getuserinfo', {
        access_token: await appToken(), code,
      });
      if (typeof body.userid !== 'string' || !/^[a-zA-Z0-9_.@-]{1,128}$/.test(body.userid)) {
        throw new Error('wecom_member_required');
      }
      return body.userid;
    },
  };
}
