import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';

const projectedCredentials = '/var/run/secrets/ops-mcp-kubernetes';
const responseLimit = 1024 * 1024;

export function createKubernetesRead(env: NodeJS.ProcessEnv = process.env, credentials = projectedCredentials) {
  const hostname = env.KUBERNETES_SERVICE_HOST ?? '';
  const port = Number(env.KUBERNETES_SERVICE_PORT_HTTPS ?? 443);
  if (!isIP(hostname) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('invalid in-cluster Kubernetes API address');
  }

  return async (path: string, signal: AbortSignal): Promise<unknown> => {
    const [ca, rawToken] = await Promise.all([
      readFile(credentials + '/ca.crt', { signal }),
      readFile(credentials + '/token', { encoding: 'utf8', signal }),
    ]);
    const token = rawToken.trim();
    if (!token) throw new Error('Kubernetes credentials unavailable');
    return new Promise((resolve, reject) => {
      const req = request({
        hostname, port, path, signal, ca, method: 'GET', agent: false, rejectUnauthorized: true,
        headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
      }, (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          reject(new Error('Kubernetes read failed'));
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > responseLimit) {
            res.destroy(new Error('Kubernetes response exceeds limit'));
          } else {
            chunks.push(chunk);
          }
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error('invalid Kubernetes response'));
          }
        });
      });
      req.on('error', reject);
      req.end();
    });
  };
}
