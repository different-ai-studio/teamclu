/**
 * Loopback OAuth for remote MCP servers that speak the MCP authorization spec.
 *
 * Notion, Linear, and Canva publish Streamable HTTP endpoints that return 401
 * until the client finishes browser OAuth with PKCE. Dynamic client
 * registration is enough for those three. Tokens stay in
 * `~/.amuxd/mcp-oauth/`, never in the team catalog.
 *
 * A server that already has an Authorization header skips this path.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const AUTH_TIMEOUT_MS = 5 * 60_000;

export function defaultOAuthStoreDir() {
  return process.env.TEAMCLU_MCP_OAUTH_DIR || path.join(os.homedir(), ".amuxd", "mcp-oauth");
}

export function oauthStorePath(serverUrl, storeDir = defaultOAuthStoreDir()) {
  const hash = createHash("sha256").update(serverUrl).digest("hex").slice(0, 24);
  return path.join(storeDir, `${hash}.json`);
}

export function isMcpUnauthorized(err) {
  if (!err || typeof err !== "object") return false;
  if (err.name === "UnauthorizedError") return true;
  const message = String(err.message ?? err);
  return /UnauthorizedError|Unauthorized|\b401\b|invalid_token/i.test(message);
}

export function headersHaveAuthorization(headers) {
  if (!headers || typeof headers !== "object") return false;
  return Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
}

function readStore(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStore(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

function openBrowser(url) {
  const platform = process.platform;
  const child =
    platform === "darwin"
      ? spawn("open", [url], { detached: true, stdio: "ignore" })
      : platform === "win32"
        ? spawn("cmd", ["/C", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true })
        : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

function listenLoopback(preferredPort) {
  return new Promise((resolve, reject) => {
    const tryListen = (port, fallback) => {
      const server = http.createServer();
      const onError = (err) => {
        server.close();
        if (fallback && err && err.code === "EADDRINUSE") {
          tryListen(0, false);
          return;
        }
        reject(err);
      };
      server.once("error", onError);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          reject(new Error("OAuth callback server did not bind a TCP port"));
          return;
        }
        resolve({ server, port: address.port });
      });
    };
    tryListen(preferredPort || 0, Boolean(preferredPort));
  });
}

/**
 * Starts a loopback callback server and returns an MCP SDK OAuth provider.
 * Call `waitForCode` after `connect` throws UnauthorizedError, then
 * `transport.finishAuth(code)` and connect again.
 */
export async function startMcpOAuth(label, serverUrl, opts = {}) {
  const storeDir = opts.storeDir ?? defaultOAuthStoreDir();
  const file = oauthStorePath(serverUrl, storeDir);
  let saved = readStore(file);
  const { server, port } = await listenLoopback(saved.port);
  const redirectUrl = `http://127.0.0.1:${port}/callback`;
  if (saved.redirectUrl && saved.redirectUrl !== redirectUrl) {
    // A new callback port means the registered redirect URI is stale.
    saved = { tokens: saved.tokens, redirectUrl, port };
    writeStore(file, saved);
  } else {
    saved.redirectUrl = redirectUrl;
    saved.port = port;
    writeStore(file, saved);
  }

  let settle = null;
  const callback = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });

  server.on("request", (req, res) => {
    const url = new URL(req.url ?? "/", redirectUrl);
    if (url.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    res.writeHead(error || !code ? 400 : 200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      error || !code
        ? "<!doctype html><title>Sign-in failed</title><p>Sign-in did not finish. You can close this window.</p>"
        : "<!doctype html><title>Signed in</title><p>Signed in. You can close this window and return to TeamClu.</p>",
    );
    if (!settle) return;
    if (error) {
      settle.reject(new Error(`OAuth error: ${error}`));
    } else if (!code) {
      settle.reject(new Error("OAuth callback missing code"));
    } else if (saved.state && state !== saved.state) {
      settle.reject(new Error("OAuth state mismatch"));
    } else {
      settle.resolve(code);
    }
    settle = null;
  });

  const persist = () => writeStore(file, saved);

  const provider = {
    get redirectUrl() {
      return redirectUrl;
    },
    get clientMetadata() {
      return {
        client_name: "TeamClu",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      };
    },
    state() {
      saved.state = randomBytes(16).toString("hex");
      persist();
      return saved.state;
    },
    clientInformation() {
      return saved.clientInformation;
    },
    saveClientInformation(clientInformation) {
      saved.clientInformation = clientInformation;
      persist();
    },
    tokens() {
      return saved.tokens;
    },
    saveTokens(tokens) {
      saved.tokens = tokens;
      persist();
    },
    redirectToAuthorization(authorizationUrl) {
      const href = String(authorizationUrl);
      console.error(`[teamclu] MCP ${label}: open this URL to sign in: ${href}`);
      openBrowser(href);
    },
    saveCodeVerifier(codeVerifier) {
      saved.codeVerifier = codeVerifier;
      persist();
    },
    codeVerifier() {
      if (!saved.codeVerifier) throw new Error("OAuth code verifier is missing");
      return saved.codeVerifier;
    },
    invalidateCredentials(scope) {
      if (scope === "all" || scope === "client") delete saved.clientInformation;
      if (scope === "all" || scope === "tokens") delete saved.tokens;
      if (scope === "all" || scope === "verifier") delete saved.codeVerifier;
      persist();
    },
  };

  return {
    provider,
    waitForCode(timeoutMs = AUTH_TIMEOUT_MS) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`OAuth sign-in timed out for ${label}`));
        }, timeoutMs);
        callback.then(
          (code) => {
            clearTimeout(timer);
            resolve(code);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });
    },
    close() {
      server.close();
    },
  };
}
