// services/fc/src/lib/apns.ts
// HTTP/2 APNs client. Transport is injectable for testability — production
// transport is built from node:http2 once per process.
import http2 from 'node:http2';

export function createHttp2Transport(host) {
  let session = null;
  function ensure() {
    if (!session || session.closed || session.destroyed) {
      session = http2.connect(`https://${host}:443`);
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

/**
 * `send` posts an ordinary alert push. `sendLiveActivity` posts to an
 * ActivityKit push token: Apple requires `apns-push-type: liveactivity` and the
 * app's bundle id suffixed with `.push-type.liveactivity` as the topic, and
 * rejects the push (400 TopicDisallowed / InvalidPushType) otherwise.
 */
export function createApnsClient({ jwt, topic, transport }) {
  async function post(deviceToken, payload, headers) {
    const body = JSON.stringify(payload);
    const token = await jwt.get();
    const res = await transport({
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
    async send(deviceToken, payload) {
      return post(deviceToken, payload, {
        'apns-topic': topic,
        'apns-push-type': 'alert',
      });
    },
    async sendLiveActivity(activityToken, payload) {
      return post(activityToken, payload, {
        'apns-topic': `${topic}.push-type.liveactivity`,
        'apns-push-type': 'liveactivity',
        // An `end` is user-visible (the lock screen shows the result), so it
        // goes out immediately rather than being coalesced for power.
        'apns-priority': '10',
      });
    },
  };
}
