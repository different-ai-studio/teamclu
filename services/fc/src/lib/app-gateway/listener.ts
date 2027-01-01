import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { TLSSocket } from "node:tls";
import { X509Certificate } from "node:crypto";
import { authorizeAppRequest } from "./authorize.js";

const maxBytes = 32 * 1024;
const path = "/internal/app-gateway/authorize";

export function createGatewayListener(
  env: NodeJS.ProcessEnv,
  deps: Parameters<typeof authorizeAppRequest>[1],
) {
  const enabled = env.APPS_GATEWAY_AUTH_ENABLED;
  if (enabled === undefined || enabled === "false") return null;
  const namespace = env.APPS_GATEWAY_AUTH_NAMESPACE;
  const port = Number(env.APPS_GATEWAY_AUTH_PORT ?? 9443);
  const publicPort = Number(env.PORT);
  if (
    enabled !== "true" ||
    !["teamclu-dev", "teamclu-prod"].includes(namespace ?? "") ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    port === (Number.isInteger(publicPort) && publicPort > 0 ? publicPort : 9000)
  ) {
    throw new Error("Invalid Apps gateway authorization listener settings");
  }
  const expected = `app-external-gateway.${namespace}.svc.cluster.local`;
  function pem(key: string) {
    if (!env[key]) throw new Error("Missing " + key);
    return readFileSync(env[key]!);
  }
  const ca = pem("APPS_GATEWAY_AUTH_CA_FILE");
  if (!new X509Certificate(ca).ca) throw new Error("Expected an Apps gateway client CA");
  const cert = pem("APPS_GATEWAY_AUTH_CERT_FILE");
  const leaf = new X509Certificate(cert);
  if (leaf.ca || Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) {
    throw new Error("Invalid Apps gateway server certificate");
  }
  const server = createServer(
    {
      ca,
      cert,
      key: pem("APPS_GATEWAY_AUTH_KEY_FILE"),
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      handshakeTimeout: 5000,
      headersTimeout: 5000,
      requestTimeout: 10000,
    },
    async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const fail = (status: number) => {
        res.writeHead(status, { Connection: "close" });
        res.end();
      };
      try {
        const tls = req.socket as TLSSocket;
        const peer = tls.getPeerX509Certificate();
        if (
          !tls.authorized ||
          !peer ||
          peer.checkHost(expected, {
            subject: "never",
            wildcards: false,
          }) !== expected ||
          Date.parse(peer.validTo) <= Date.now()
        )
          return fail(403);
        if (req.url !== path) return fail(404);
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          return fail(405);
        }
        if (
          !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") ||
          req.headers["content-encoding"]
        )
          return fail(415);
        if (Number(req.headers["content-length"]) > maxBytes) return fail(413);
        let received = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          received += chunk.length;
          if (received > maxBytes) return fail(413);
          chunks.push(chunk);
        }
        let raw: unknown;
        try {
          raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        } catch {
          return fail(400);
        }
        const decision = await authorizeAppRequest(raw, { ...deps, env });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(decision));
      } catch {
        if (!res.headersSent && !res.destroyed) fail(503);
      }
    },
  );
  return { server, port };
}
