// services/fc/src/lib/apns.ts
// HTTP/2 APNs client. Transport is injectable for testability — production
// transport is built from node:http2 once per process.
import http2 from 'node:http2';

export function createHttp2Transport(host, connect = http2.connect) {
  let session = null;
  function ensure() {
    if (!session || session.closed || session.destroyed) {
      const s = connect(`https://${host}:443`);
      // Without an 'error' listener, Apple resetting the long-lived connection
      // (ECONNRESET) is an unhandled 'error' event and exits the process
      // (#2446). Requests in flight still fail through their own stream
      // errors; this only forgets the session so the next push reconnects.
      const forget = () => { if (session === s) session = null; };
      s.on('error', (err) => {
        console.warn(`[apns] ${host} session error: ${err?.code ?? err?.message ?? err}`);
        forget();
      });
      // GOAWAY: Apple is closing this connection; new streams must go elsewhere.
      s.on('goaway', forget);
      s.on('close', forget);
      session = s;
    }
    return session;
  }
  return async function transport({ method, path, headers, body }) {
    const s = ensure();
    return new Promise((resolve, reject) => {
      const req = s.request({ ':method': method, ':path': path, ...headers });
      let chunks = [];
      let status = 0;
      req.on('response', h => { status = h[':status']; });
      req.on('data', c => chunks.push(c));
      req.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  };
}

export const APNS_HOSTS = {
  production: 'api.push.apple.com',
  sandbox: 'api.sandbox.push.apple.com',
};

/** 'sandbox' or 'production'; anything else falls back to `fallback`. */
export function normalizeApnsEnvironment(env, fallback = 'production') {
  if (env === 'sandbox' || env === 'production') return env;
  return fallback === 'sandbox' ? 'sandbox' : 'production';
}

/**
 * One HTTP/2 transport per APNs host, each created on first use. A token is
 * only valid on the host of the build that minted it (debug / dev-client =
 * sandbox, TestFlight / App Store = production), and one FC serves both.
 */
export function createApnsTransportPool({ defaultEnvironment = 'production', makeTransport = createHttp2Transport } = {}) {
  const fallback = normalizeApnsEnvironment(defaultEnvironment);
  const transports = new Map();
  return function transportFor(environment) {
    const env = normalizeApnsEnvironment(environment, fallback);
    let t = transports.get(env);
    if (!t) {
      t = makeTransport(APNS_HOSTS[env]);
      transports.set(env, t);
    }
    return t;
  };
}

/**
 * APNs answers that mean the token will never work again for this topic and
 * host, so its row should be revoked / deleted. Deliberately NOT here:
 * `BadEnvironmentKeyInToken`, `InvalidProviderToken`, `TopicDisallowed` — those
 * are FC's key or configuration, and revoking on them would wipe every user's
 * token over one bad deploy.
 */
export function isDeadTokenResponse(res) {
  if (!res) return false;
  return res.status === 410
    || res.reason === 'BadDeviceToken'
    || res.reason === 'Unregistered'
    || res.reason === 'DeviceTokenNotForTopic';
}

/**
 * `send` posts an ordinary alert push. `sendLiveActivity` posts to an
 * ActivityKit push token: Apple requires `apns-push-type: liveactivity` and the
 * app's bundle id suffixed with `.push-type.liveactivity` as the topic, and
 * rejects the push (400 TopicDisallowed / InvalidPushType) otherwise.
 */
export function createApnsClient({ jwt, topic, transport = null, transportFor = null }) {
  // `route` is the token row's own { topic, environment } (#2050); either
  // missing falls back to the client's default topic / transport.
  async function post(deviceToken, payload, headers, environment) {
    const body = JSON.stringify(payload);
    const token = await jwt.get();
    const send = transportFor ? transportFor(environment ?? null) : transport;
    const res = await send({
      method: 'POST',
      path: `/3/device/${deviceToken}`,
      headers: {
        authorization: `bearer ${token}`,
        ...headers,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      },
      body,
    });
    let reason = null;
    if (res.status >= 400 && res.body) {
      try { reason = JSON.parse(res.body).reason ?? null; } catch {}
    }
    return { status: res.status, reason };
  }

  return {
    async send(deviceToken, payload, route: { topic?: string | null; environment?: string | null } = {}) {
      return post(deviceToken, payload, {
        'apns-topic': route?.topic || topic,
        'apns-push-type': 'alert',
      }, route?.environment);
    },
    async sendLiveActivity(activityToken, payload, route: { topic?: string | null; environment?: string | null } = {}) {
      return post(activityToken, payload, {
        'apns-topic': `${route?.topic || topic}.push-type.liveactivity`,
        'apns-push-type': 'liveactivity',
        // An `end` is user-visible (the lock screen shows the result), so it
        // goes out immediately rather than being coalesced for power.
        'apns-priority': '10',
      }, route?.environment);
    },
  };
}
