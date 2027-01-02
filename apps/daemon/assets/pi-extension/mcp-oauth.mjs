/**
 * Loopback OAuth for remote MCP servers that speak the MCP authorization spec.
 *
 * Notion, Linear, and Canva publish Streamable HTTP endpoints that return 401
 * until the client finishes browser OAuth with PKCE. Dynamic client
 * registration is enough for those three. Tokens stay in
 * `~/.amuxd/mcp-oauth/`, never in the team catalog.
 *
 * A server that already has an Authorization header skips this path.
 *
 * Several pi hosts share one store file per server, so:
 * - Every read comes from disk and every write happens under a cross-process
 *   lock. Tokens are always stored together with the client they were issued
 *   to; a refresh token sent with another client_id is rejected.
 * - Requests only ever refresh silently. `fetch` replaces the SDK transport's
 *   own `authProvider`, which would open a browser from any 401, including the
 *   background GET stream and `tools/list`.
 * - The browser opens only from `signIn`, which the bridge calls when a tool
 *   is used (#2818). One sign-in runs per server across all hosts, and the
 *   callback port is bound for that flow alone.
 *
 * The SDK's auth helpers are passed in so this module stays dependency-free.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const AUTH_TIMEOUT_MS = 5 * 60_000;
const OAUTH_REQUEST_TIMEOUT_MS = 20_000;
const STORE_LOCK_TTL_MS = 3 * 60_000;
const LOCK_POLL_MS = 100;
const SIGN_IN_POLL_MS = 500;
/** After an abandoned or failed sign-in, ordinary tool calls do not reopen the
 *  browser for this long. The dedicated sign-in tool ignores it. */
const SIGN_IN_COOLDOWN_MS = 10 * 60_000;

/** Per-process state, shared across re-imports of this module. */
const SHARED = (globalThis.__teamcluMcpOAuth ??= { refreshing: new Map(), signingIn: new Map() });

export function defaultOAuthStoreDir() {
  return process.env.TEAMCLU_MCP_OAUTH_DIR || path.join(os.homedir(), ".amuxd", "mcp-oauth");
}

export function oauthStorePath(serverUrl, storeDir = defaultOAuthStoreDir()) {
  const hash = createHash("sha256").update(serverUrl).digest("hex").slice(0, 24);
  return path.join(storeDir, `${hash}.json`);
}

export function headersHaveAuthorization(headers) {
  if (!headers || typeof headers !== "object") return false;
  return Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
}

function oauthError(code, message, extra = {}) {
  const err = new Error(message);
  err.name = "McpOAuthError";
  err.oauthCode = code;
  return Object.assign(err, extra);
}

/** "required" (needs an interactive sign-in), "failed" (a sign-in or refresh
 *  did not complete), or undefined for anything that is not ours. Matched on a
 *  field because errors cross module instances. */
export function mcpOAuthErrorCode(err) {
  return err && typeof err === "object" && typeof err.oauthCode === "string" ? err.oauthCode : undefined;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

const readStore = (file) => readJson(file) ?? {};

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
}

function writeStore(file, value) {
  ensureDir(file);
  // Earlier versions kept the in-flight PKCE verifier and state here.
  const { state: _state, codeVerifier: _verifier, ...clean } = value;
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const body = `${JSON.stringify(clean)}\n`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows refuses the rename while another process has the file open.
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(file, body, { mode: 0o600 });
  }
}

// ---------------------------------------------------------------------------
// Cross-process lock
// ---------------------------------------------------------------------------

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

function readLock(file) {
  const held = readJson(file);
  if (held) return held;
  try {
    // Created but not written yet, or left empty by a crash.
    const age = Date.now() - fs.statSync(file).mtimeMs;
    return { pid: process.pid, expiresAt: age < 5_000 ? Date.now() + 5_000 : 0 };
  } catch {
    return null;
  }
}

function tryLock(file, ttlMs) {
  ensureDir(file);
  const id = randomBytes(8).toString("hex");
  const record = { id, pid: process.pid, expiresAt: Date.now() + ttlMs };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      const owned = () => readJson(file)?.id === id;
      return {
        update(extra) {
          if (!owned()) return;
          Object.assign(record, extra);
          try {
            fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
          } catch {}
        },
        release() {
          if (owned()) fs.rmSync(file, { force: true });
        },
      };
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      const held = readLock(file);
      if (held && pidAlive(held.pid) && held.expiresAt > Date.now()) return null;
      if (held) fs.rmSync(file, { force: true });
    }
  }
  return null;
}

async function withLock(file, fn) {
  const deadline = Date.now() + STORE_LOCK_TTL_MS;
  let lock = tryLock(file, STORE_LOCK_TTL_MS);
  while (!lock) {
    if (Date.now() > deadline) throw oauthError("failed", "Timed out waiting for another process to refresh OAuth tokens");
    await sleep(LOCK_POLL_MS);
    lock = tryLock(file, STORE_LOCK_TTL_MS);
  }
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// Browser and callback
// ---------------------------------------------------------------------------

function openBrowser(url) {
  if (process.env.TEAMCLU_MCP_OAUTH_NO_BROWSER === "1") return;
  const platform = process.platform;
  const child =
    platform === "darwin"
      ? spawn("open", [url], { detached: true, stdio: "ignore" })
      : platform === "win32"
        ? // `cmd /C start` would cut the URL at its first `&`.
          spawn("rundll32", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true })
        : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

function page(res, status, title, text) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", connection: "close" });
  res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><p>${text}</p>`);
}

/**
 * Listens on a fresh loopback port for one callback carrying `state`.
 * `exchange(code)` runs before the page is answered, so the browser only says
 * "Signed in" once the tokens are stored. A callback from an older tab is
 * turned away without ending this flow.
 */
export async function listenForCallback(state, exchange) {
  const server = http.createServer();
  let settle;
  const done = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  done.catch(() => {});
  let taken = false;

  server.on("request", async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    if (url.searchParams.get("state") !== state || taken) {
      page(res, 400, "Sign-in link expired", "This sign-in page is out of date. Close it and use the newest one, or try again from TeamClu.");
      return;
    }
    taken = true;
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    try {
      if (error) throw oauthError("failed", `OAuth error: ${error}`);
      if (!code) throw oauthError("failed", "OAuth callback missing code");
      const result = await exchange(code);
      page(res, 200, "Signed in", "Signed in. You can close this window and return to TeamClu.");
      settle.resolve(result);
    } catch (e) {
      page(res, 400, "Sign-in failed", "Sign-in did not finish. You can close this window and try again from TeamClu.");
      settle.reject(e);
    }
  });

  const port = await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });

  return {
    port,
    redirectUrl: `http://127.0.0.1:${port}/callback`,
    wait(timeoutMs, label) {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          if (!taken) reject(oauthError("failed", `OAuth sign-in timed out for ${label}`));
        }, timeoutMs);
      });
      return Promise.race([done, timeout]).finally(() => clearTimeout(timer));
    },
    close() {
      server.close();
      server.closeIdleConnections?.();
    },
  };
}

// ---------------------------------------------------------------------------
// Per-server client
// ---------------------------------------------------------------------------

/**
 * `sdk` is `@modelcontextprotocol/sdk/client/auth.js`.
 * `opts.headers` are the server's configured headers, sent to the
 * authorization server too, as the SDK transport used to.
 */
export function createMcpOAuth(label, serverUrl, sdk, opts = {}) {
  const file = oauthStorePath(serverUrl, opts.storeDir ?? defaultOAuthStoreDir());
  const storeLock = `${file}.lock`;
  const signInLock = `${file}.signin.lock`;
  const baseFetch = opts.fetch ?? ((...args) => fetch(...args));
  const open = opts.openBrowser ?? openBrowser;
  const timeoutMs = opts.timeoutMs ?? AUTH_TIMEOUT_MS;
  const url = new URL(serverUrl);
  let lastFailure = null;
  let supported;

  /** A fetch for one OAuth exchange that remembers what the SDK hides: it
   *  swallows network errors in discovery and maps unknown errors to 500s. */
  function oauthFetch() {
    const seen = { transient: false, postStatus: 0 };
    const fn = async (target, init = {}) => {
      const headers = new Headers(opts.headers ?? {});
      new Headers(init.headers ?? {}).forEach((v, k) => headers.set(k, v));
      try {
        const res = await baseFetch(target, {
          ...init,
          headers,
          signal: AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS),
        });
        if (res.status >= 500 || res.status === 429 || res.status === 408) seen.transient = true;
        if (init.method === "POST") seen.postStatus = res.status;
        return res;
      } catch (e) {
        seen.transient = true;
        throw e;
      }
    };
    return { fn, seen };
  }

  async function discover(challenge, fetchFn) {
    const resourceMetadataUrl = challenge?.resourceMetadataUrl ? new URL(challenge.resourceMetadataUrl) : undefined;
    const info = await sdk.discoverOAuthServerInfo(url, { resourceMetadataUrl, fetchFn });
    return {
      server: info.authorizationServerUrl,
      metadata: info.authorizationServerMetadata,
      resourceMetadata: info.resourceMetadata,
      resource: await sdk.selectResourceURL(url, {}, info.resourceMetadata),
    };
  }

  const transientError = (e) =>
    oauthError("failed", `Could not reach the sign-in service for ${label}: ${e?.message ?? e ?? "try again later"}`);

  /** Whether a 401 from this server can be answered with OAuth at all. */
  async function supportsOAuth(challenge) {
    if (supported !== undefined) return supported;
    const { fn, seen } = oauthFetch();
    let found;
    try {
      found = await discover(challenge, fn);
    } catch (e) {
      if (seen.transient) throw transientError(e);
      return (supported = false);
    }
    const ok = Boolean(found.metadata || found.resourceMetadata);
    if (!ok && seen.transient) throw transientError();
    return (supported = ok);
  }

  function challengeOf(res, saved) {
    const c = sdk.extractWWWAuthenticateParams(res) ?? {};
    return {
      resourceMetadataUrl: c.resourceMetadataUrl ? String(c.resourceMetadataUrl) : saved.resourceMetadataUrl,
      scope: c.scope || saved.scope,
      error: c.error,
    };
  }

  function markRequired(saved, challenge, dropClient = false) {
    const next = { ...saved, signInRequired: true };
    delete next.tokens;
    if (dropClient) delete next.clientInformation;
    if (challenge.resourceMetadataUrl) next.resourceMetadataUrl = challenge.resourceMetadataUrl;
    if (challenge.scope) next.scope = challenge.scope;
    writeStore(file, next);
  }

  /** Returns a newer access token than `rejected`, or null when only an
   *  interactive sign-in can help. */
  function renew(rejected, challenge) {
    let pending = SHARED.refreshing.get(file);
    if (!pending) {
      pending = withLock(storeLock, async () => {
        const saved = readStore(file);
        const current = saved.tokens?.access_token;
        if (current && current !== rejected) return current;
        if (!saved.tokens?.refresh_token || !saved.clientInformation) {
          if (current || !saved.signInRequired) markRequired(saved, challenge);
          return null;
        }
        const { fn, seen } = oauthFetch();
        let found;
        try {
          found = await discover(challenge, fn);
        } catch (e) {
          throw transientError(e);
        }
        if (seen.transient && !found.metadata) throw transientError();
        try {
          const tokens = await sdk.refreshAuthorization(found.server, {
            metadata: found.metadata,
            clientInformation: saved.clientInformation,
            refreshToken: saved.tokens.refresh_token,
            resource: found.resource,
            fetchFn: fn,
          });
          writeStore(file, { ...saved, tokens, resourceMetadataUrl: challenge.resourceMetadataUrl });
          console.error(`[teamclu] MCP ${label}: refreshed OAuth token`);
          return tokens.access_token;
        } catch (e) {
          const refused = seen.postStatus >= 400 && seen.postStatus < 500 && ![408, 429].includes(seen.postStatus);
          if (!refused) throw transientError(e);
          console.error(`[teamclu] MCP ${label}: OAuth refresh refused (${e?.errorCode ?? seen.postStatus}: ${e?.message ?? e})`);
          markRequired(saved, challenge, true);
          return null;
        }
      }).finally(() => SHARED.refreshing.delete(file));
      SHARED.refreshing.set(file, pending);
    }
    return pending;
  }

  const requiredError = (extra) =>
    oauthError("required", `MCP server ${label} needs the user to sign in`, extra);

  async function send(target, init, token) {
    const headers = new Headers(init.headers ?? {});
    if (token) headers.set("authorization", `Bearer ${token}`);
    return baseFetch(target, { ...init, headers });
  }

  async function authorizedFetch(target, init = {}) {
    const saved = readStore(file);
    let token = saved.tokens?.access_token;
    let res = await send(target, init, token);

    if (res.status === 403 && token) {
      const challenge = challengeOf(res, saved);
      if (challenge.error === "insufficient_scope") {
        lastFailure = requiredError({ replace: token, scope: challenge.scope });
      }
      return res;
    }
    if (res.status !== 401) {
      if (res.ok) {
        lastFailure = null;
        if (!token && saved.signInRequired) {
          // The server stopped asking for a sign-in.
          await withLock(storeLock, () => {
            const { signInRequired: _r, signInFailedAt: _f, ...rest } = readStore(file);
            writeStore(file, rest);
          }).catch(() => {});
        }
      }
      return res;
    }

    const challenge = challengeOf(res, saved);
    if (!token && !saved.signInRequired && !(await supportsOAuth(challenge))) return res;

    const next = await renew(token, challenge);
    if (next) {
      await res.body?.cancel().catch(() => {});
      token = next;
      res = await send(target, init, token);
      if (res.status !== 401) {
        if (res.ok) lastFailure = null;
        return res;
      }
      lastFailure = requiredError({ replace: token, scope: challenge.scope });
      return res;
    }
    lastFailure = requiredError({ scope: challenge.scope });
    return res;
  }

  async function transportFetch(target, init = {}) {
    try {
      return await authorizedFetch(target, init);
    } catch (e) {
      if (!mcpOAuthErrorCode(e)) throw e;
      lastFailure = e;
      // EventSource hides a thrown error behind a generic one; a 401 keeps
      // both transports on the path `explain` recognizes.
      return new Response("", { status: 401 });
    }
  }

  /** Maps a transport error back to the OAuth outcome behind it. */
  function explain(err) {
    if (!lastFailure || mcpOAuthErrorCode(err)) return err;
    return err?.code === 401 || err?.code === 403 ? lastFailure : err;
  }

  const usable = (saved, replace) => Boolean(saved.tokens?.access_token) && saved.tokens.access_token !== replace;

  async function runSignIn(flow, { replace, scope }) {
    const deadline = Date.now() + timeoutMs + 60_000;
    for (;;) {
      const lock = tryLock(signInLock, timeoutMs + 2 * 60_000);
      if (lock) {
        try {
          if (usable(readStore(file), replace)) return;
          await interactiveSignIn(flow, lock, scope);
          return;
        } catch (e) {
          await withLock(storeLock, () => {
            const saved = readStore(file);
            if (!usable(saved, replace)) writeStore(file, { ...saved, signInFailedAt: Date.now() });
          }).catch(() => {});
          throw mcpOAuthErrorCode(e) ? e : oauthError("failed", `OAuth sign-in for ${label} failed: ${e?.message ?? e}`);
        } finally {
          lock.release();
        }
      }
      // Another host is signing in: share its outcome.
      while (readLock(signInLock) && Date.now() < deadline) {
        const held = readLock(signInLock);
        if (!held || !pidAlive(held.pid) || held.expiresAt <= Date.now()) break;
        if (held.url) flow.announce(held.url);
        await sleep(SIGN_IN_POLL_MS);
      }
      const saved = readStore(file);
      if (usable(saved, replace)) return;
      if (saved.signInFailedAt && Date.now() - saved.signInFailedAt < 5_000) {
        throw oauthError("failed", `OAuth sign-in for ${label} did not finish`);
      }
      if (Date.now() >= deadline) throw oauthError("failed", `OAuth sign-in timed out for ${label}`);
    }
  }

  async function interactiveSignIn(flow, lock, wantedScope) {
    const saved = readStore(file);
    const { fn, seen } = oauthFetch();
    let found;
    try {
      found = await discover(saved, fn);
    } catch (e) {
      throw transientError(e);
    }
    if (seen.transient && !found.metadata) throw transientError();
    const scope = wantedScope || saved.scope || found.resourceMetadata?.scopes_supported?.join(" ") || undefined;
    const state = randomBytes(16).toString("hex");
    let clientInformation;
    let codeVerifier;

    const callback = await listenForCallback(state, async (code) => {
      const tokens = await sdk.exchangeAuthorization(found.server, {
        metadata: found.metadata,
        clientInformation,
        authorizationCode: code,
        codeVerifier,
        redirectUri: callback.redirectUrl,
        resource: found.resource,
        fetchFn: oauthFetch().fn,
      });
      await withLock(storeLock, () =>
        writeStore(file, {
          tokens,
          clientInformation,
          redirectUrl: callback.redirectUrl,
          port: callback.port,
          resourceMetadataUrl: saved.resourceMetadataUrl,
          scope: wantedScope || saved.scope,
        }),
      );
    });
    try {
      // A client per sign-in: its redirect always matches the bound port, and
      // it reaches the store only alongside the tokens issued to it.
      clientInformation = await sdk.registerClient(found.server, {
        metadata: found.metadata,
        clientMetadata: {
          client_name: "TeamClu",
          redirect_uris: [callback.redirectUrl],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        scope,
        fetchFn: fn,
      });
      const started = await sdk.startAuthorization(found.server, {
        metadata: found.metadata,
        clientInformation,
        state,
        redirectUrl: callback.redirectUrl,
        scope,
        resource: found.resource,
      });
      codeVerifier = started.codeVerifier;
      const target = new URL(String(started.authorizationUrl));
      if (target.protocol !== "https:" && target.protocol !== "http:") {
        throw oauthError("failed", `Unsupported authorization URL scheme for ${label}`);
      }
      lock.update({ url: target.href });
      flow.announce(target.href);
      console.error(`[teamclu] MCP ${label}: waiting for browser sign-in at ${target.origin}${target.pathname}`);
      open(target.href);
      await callback.wait(timeoutMs, label);
      console.error(`[teamclu] MCP ${label}: signed in`);
    } finally {
      callback.close();
    }
  }

  return {
    fetch: transportFetch,
    explain,

    /** Known to need a sign-in, without asking the server. */
    needsSignIn() {
      const saved = readStore(file);
      return saved.signInRequired === true && !saved.tokens?.access_token;
    },
    hasTokens() {
      return Boolean(readStore(file).tokens?.access_token);
    },
    /** A recent sign-in was abandoned or failed. */
    coolingDown() {
      const at = readStore(file).signInFailedAt;
      return typeof at === "number" && Date.now() - at < SIGN_IN_COOLDOWN_MS;
    },

    /**
     * Starts, or joins, the one interactive sign-in for this server.
     * Resolves `url` once the authorization page is known and `done` once
     * tokens are stored. `cause` is the "required" error that led here.
     */
    signIn(cause) {
      let flow = SHARED.signingIn.get(file);
      if (flow) return flow;
      flow = {};
      flow.url = new Promise((resolve) => {
        flow.announce = resolve;
      });
      flow.done = runSignIn(flow, { replace: cause?.replace, scope: cause?.scope }).finally(() => {
        SHARED.signingIn.delete(file);
      });
      flow.done.catch(() => {});
      SHARED.signingIn.set(file, flow);
      return flow;
    },
  };
}
