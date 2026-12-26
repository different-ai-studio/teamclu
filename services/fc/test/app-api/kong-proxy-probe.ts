import { randomBytes } from 'node:crypto';
import { request } from 'node:http';

type Credential = { caller: string; username: string; password: string };

type Fixture = Credential & {
  origin: string;
  host: string;
  path: string;
  retained?: Credential;
};

const checks = {
  before: [['normal', 404]],
  granted: [['normal', 200], ['missing', 401], ['wrong', 401], ['method', 404], ['path', 404]],
  revoked: [['normal', 404], ['normal', 404], ['normal', 404]],
} as const;
const fixtureChecks = {
  ...checks,
  both: [['normal', 200], ['retained', 200]],
  selective: [['normal', 403], ['retained', 200]],
} as const;
type Mode = typeof fixtureChecks[keyof typeof fixtureChecks][number][0];

function checkPhase(value: string): asserts value is keyof typeof fixtureChecks {
  if (!Object.hasOwn(fixtureChecks, value)) throw Error('Unknown proxy fixture phase');
}

// No redirects, configurable remote address or use of the developer's App credentials.
async function probe(fixture: Fixture, mode: Mode, { username, password }: Credential) {
  const { host, path, origin } = fixture;
  if (!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(origin) || !username || !password) {
    throw Error('Requires an isolated loopback fixture and disposable credentials');
  }
  const headers: Record<string, string> = { Host: host };
  if (mode !== 'missing') {
    const secret = mode === 'wrong' ? randomBytes(32).toString('base64url') : password;
    headers.Authorization = 'Basic ' + Buffer.from(username + ':' + secret).toString('base64');
  }
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = request(origin, {
      path: path + (mode === 'path' ? '/other' : ''),
      method: mode === 'method' ? 'POST' : 'GET', headers, signal: AbortSignal.timeout(5000), agent: false,
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 16384) res.destroy(Error('Oversized proxy response'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {}; }
        catch { /* Never log response bodies or parse errors containing them. */ }
        resolve({ status: res.statusCode!, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

export async function verifyKongProxyPhase(phase: string, fixture: Fixture) {
  checkPhase(phase);
  if ((phase === 'both' || phase === 'selective') &&
      (!fixture.retained?.username || !fixture.retained.password ||
       fixture.retained.username === fixture.username || fixture.retained.caller === fixture.caller)) {
    throw Error('Two distinct fixture callers required');
  }
  const statuses: number[] = [];
  for (const [mode, expected] of fixtureChecks[phase]) {
    const credential = mode === 'retained' ? fixture.retained! : fixture;
    const { status, body } = await probe(fixture, mode, credential);
    if (status !== expected) throw Error(`${phase} ${mode} expected ${expected}, received ${status}`);
    if (status === 404 && body.message !== 'no Route matched with those values') throw Error('Expected Kong no-route');
    if (status === 200 && (body.verified !== true || body.caller !== credential.caller)) throw Error('Invalid caller proof');
    statuses.push(status);
  }
  return statuses;
}

// QA A checks the caller and target against the protected B response. Only
// redacted evidence leaves the App. The final normal request crosses token expiry.
export function verifyKongProbeEvidence(input: Record<keyof typeof checks, Record<string, unknown>[]>) {
  const ids = new Set<string>();
  let lastTime = 0;
  let thumbprint: string | undefined;
  for (const phase of ['before', 'granted', 'revoked'] as const) {
    const expected = phase === 'granted' ? [...checks.granted, checks.granted[0]] : checks[phase];
    const rows = input[phase];
    if (rows.length !== expected.length) throw Error(`Incomplete ${phase} evidence`);
    for (const [i, [mode, status]] of expected.entries()) {
      const row = rows[i];
      const time = typeof row?.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
      const success = status === 200;
      if (!Number.isFinite(time) || time < lastTime ||
          typeof row.requestId !== 'string' || !row.requestId.trim() || ids.has(row.requestId) ||
          row.probe !== 'qa-2716' || row.mode !== mode || row.status !== status ||
          row.kong !== true || row.noRoute !== (status === 404) ||
          row.provider !== success || row.authorized !== success || row.basicStripped !== success ||
          (!success && row.thumbprint !== null)) throw Error(`Invalid ${phase} sample ${i + 1}`);
      if (success) {
        if (typeof row.thumbprint !== 'string' || !/^[\w-]{43}$/.test(row.thumbprint) ||
            (thumbprint && (thumbprint !== row.thumbprint || time - Date.parse(String(rows[0].timestamp)) < 65000))) {
          throw Error('Invalid signing key or token renewal evidence');
        }
        thumbprint = row.thumbprint;
      }
      lastTime = time;
      ids.add(row.requestId);
    }
  }
}
