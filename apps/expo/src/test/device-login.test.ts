import { describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  },
}));

import { CloudApiError } from "../lib/cloud-api/client";
import {
  createDeviceLoginClient,
  createDeviceLoginFlow,
  deviceLoginRouteForLink,
  displayDeviceLoginServer,
  normalizeDeviceLoginServer,
  parseDeviceLoginCode,
  parseDeviceLoginPayload,
  runDeviceLogin,
  type DeviceLoginClaim,
  type DeviceLoginClient,
  type DeviceLoginRedeem,
} from "../features/onboarding/device-login";

const CODE = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_6"; // 43 chars
const CLAIM_TOKEN = "Z".repeat(43);

describe("parseDeviceLoginCode", () => {
  it("reads the code from the desktop's QR payload", () => {
    expect(CODE).toHaveLength(43);
    expect(parseDeviceLoginCode(`teamclu://device-login?code=${CODE}`)).toBe(CODE);
  });

  it("accepts any scheme whose host is device-login", () => {
    expect(parseDeviceLoginCode(`com.teamclu://device-login?code=${CODE}`)).toBe(CODE);
    expect(parseDeviceLoginCode(`belayo://device-login?code=${CODE}`)).toBe(CODE);
    expect(parseDeviceLoginCode(`teamclu:///device-login?code=${CODE}`)).toBe(CODE);
    expect(parseDeviceLoginCode(`teamclu://device-login/?foo=1&code=${CODE}#x`)).toBe(CODE);
  });

  it("reads the code from the desktop's web QR payload", () => {
    expect(parseDeviceLoginCode(`https://api.teamclu.cn/device-login?code=${CODE}`)).toBe(CODE);
    expect(parseDeviceLoginCode(`http://localhost:9000/device-login/?code=${CODE}`)).toBe(CODE);
    expect(parseDeviceLoginCode(`https://api.teamclu.cn/join/device-login?code=${CODE}`)).toBeNull();
  });

  it("accepts the bare path expo-router passes to redirectSystemPath", () => {
    expect(parseDeviceLoginCode(`device-login?code=${CODE}`)).toBe(CODE);
    expect(parseDeviceLoginCode(`/device-login?code=${CODE}`)).toBe(CODE);
  });

  it("rejects other links and malformed codes", () => {
    expect(parseDeviceLoginCode(null)).toBeNull();
    expect(parseDeviceLoginCode("")).toBeNull();
    expect(parseDeviceLoginCode("https://example.com/?code=" + CODE)).toBeNull();
    expect(parseDeviceLoginCode(`teamclu://invite/${CODE}`)).toBeNull();
    expect(parseDeviceLoginCode(`teamclu://device-login-x?code=${CODE}`)).toBeNull();
    expect(parseDeviceLoginCode("teamclu://device-login")).toBeNull();
    expect(parseDeviceLoginCode("teamclu://device-login?code=short")).toBeNull();
    expect(parseDeviceLoginCode(`teamclu://device-login?code=${CODE}x`)).toBeNull();
    expect(parseDeviceLoginCode(`teamclu://device-login?code=${CODE.slice(0, 42)}+`)).toBeNull();
    expect(parseDeviceLoginCode(`teamclu://session/device-login?code=${CODE}`)).toBeNull();
  });

  it("maps a link to the in-app route", () => {
    expect(deviceLoginRouteForLink(`com.teamclu://device-login?code=${CODE}`)).toBe(
      `/device-login?code=${CODE}`,
    );
    expect(
      deviceLoginRouteForLink(
        `teamclu://device-login?code=${CODE}&server=${encodeURIComponent("https://teamclu.mx5.cn/")}`,
      ),
    ).toBe(`/device-login?code=${CODE}&server=${encodeURIComponent("https://teamclu.mx5.cn")}`);
    expect(deviceLoginRouteForLink(`https://teamclu.mx5.cn/device-login?code=${CODE}`)).toBe(
      `/device-login?code=${CODE}&server=${encodeURIComponent("https://teamclu.mx5.cn")}`,
    );
    expect(deviceLoginRouteForLink("teamclu://session/abc")).toBeNull();
  });
});

describe("parseDeviceLoginPayload", () => {
  it("extracts explicit server parameter and normalizes it", () => {
    expect(
      parseDeviceLoginPayload(
        `teamclu://device-login?code=${CODE}&server=${encodeURIComponent("https://teamclu.mx5.cn/")}`,
      ),
    ).toEqual({ code: CODE, server: "https://teamclu.mx5.cn" });
    expect(
      parseDeviceLoginPayload(
        `https://proxy.example/device-login?code=${CODE}&server=${encodeURIComponent("https://teamclu.mx5.cn")}`,
      ),
    ).toEqual({ code: CODE, server: "https://teamclu.mx5.cn" });
  });

  it("falls back to web URL origin when server param is omitted", () => {
    expect(parseDeviceLoginPayload(`https://teamclu.mx5.cn/device-login?code=${CODE}`)).toEqual({
      code: CODE,
      server: "https://teamclu.mx5.cn",
    });
    expect(parseDeviceLoginPayload(`http://localhost:9000/device-login?code=${CODE}`)).toEqual({
      code: CODE,
      server: "http://localhost:9000",
    });
  });

  it("returns server: null for legacy app-scheme links without server", () => {
    expect(parseDeviceLoginPayload(`teamclu://device-login?code=${CODE}`)).toEqual({
      code: CODE,
      server: null,
    });
    expect(parseDeviceLoginPayload(`teamclu://device-login?code=${CODE}&server=`)).toEqual({
      code: CODE,
      server: null,
    });
  });

  it("rejects non-http(s) or credentialed server values", () => {
    expect(
      parseDeviceLoginPayload(`teamclu://device-login?code=${CODE}&server=${encodeURIComponent("javascript:alert(1)")}`),
    ).toBeNull();
    expect(
      parseDeviceLoginPayload(`teamclu://device-login?code=${CODE}&server=${encodeURIComponent("ftp://example.com")}`),
    ).toBeNull();
    expect(
      parseDeviceLoginPayload(`teamclu://device-login?code=${CODE}&server=${encodeURIComponent("https://user:pass@teamclu.mx5.cn")}`),
    ).toBeNull();
    expect(normalizeDeviceLoginServer("teamclu.mx5.cn")).toBeNull();
    expect(displayDeviceLoginServer("https://teamclu.mx5.cn")).toBe("teamclu.mx5.cn");
    expect(displayDeviceLoginServer("https://teamclu.mx5.cn:8443/api")).toBe("teamclu.mx5.cn:8443/api");
  });
});

describe("createDeviceLoginClient", () => {
  it("posts without a bearer and maps errors to CloudApiError", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => ({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: { code: "not_found", message: "gone" } }),
    }));
    const client = createDeviceLoginClient({
      baseUrl: "https://api.example.test/",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const error = await client.claim(CODE, "iPhone").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CloudApiError);
    expect((error as CloudApiError).status).toBe(404);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.example.test/v1/auth/device-login/claim");
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(JSON.parse(init.body as string)).toEqual({ code: CODE, deviceLabel: "iPhone" });
  });

  it("returns the claim's match code", async () => {
    const client = createDeviceLoginClient({
      baseUrl: "https://api.example.test",
      fetchImpl: jsonFetch({ claimToken: CLAIM_TOKEN, matchCode: "47", displayName: "Matt", orgName: null, expiresAt: "x" }),
    });
    await expect(client.claim(CODE, "iPhone")).resolves.toMatchObject({ matchCode: "47" });
  });

  it.each([undefined, "", "7", "09", "100", "4a", 47])(
    "refuses a claim whose match code is %j",
    async (matchCode) => {
      const client = createDeviceLoginClient({
        baseUrl: "https://api.example.test",
        fetchImpl: jsonFetch({ claimToken: CLAIM_TOKEN, matchCode, expiresAt: "x" }),
      });
      await expect(client.claim(CODE, "iPhone")).rejects.toThrow(/match code/);
    },
  );

  it("reads redeem answers", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: "consumed", refreshToken: "rt" }),
    }));
    const client = createDeviceLoginClient({
      baseUrl: "https://api.example.test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.redeem(CLAIM_TOKEN)).resolves.toEqual({
      status: "consumed",
      refreshToken: "rt",
    });
  });
});

function jsonFetch(body: unknown): typeof fetch {
  return (async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  })) as unknown as typeof fetch;
}

const CLAIM: DeviceLoginClaim = {
  claimToken: CLAIM_TOKEN,
  matchCode: "47",
  displayName: "Matt",
  orgName: "Acme",
  expiresAt: "2999-01-01T00:00:00Z",
};

function stubClient(
  redeems: Array<DeviceLoginRedeem | Error>,
  claim: DeviceLoginClaim | Error = CLAIM,
): DeviceLoginClient & { redeemCalls: number } {
  const stub = {
    redeemCalls: 0,
    claim: vi.fn(async () => {
      if (claim instanceof Error) throw claim;
      return claim;
    }),
    redeem: vi.fn(async () => {
      const next = redeems[Math.min(stub.redeemCalls, redeems.length - 1)];
      stub.redeemCalls += 1;
      if (next instanceof Error) throw next;
      return next!;
    }),
  };
  return stub;
}

const noSleep = async () => {};

describe("runDeviceLogin", () => {
  it("polls while claimed and adopts the session exactly once on consumed", async () => {
    const client = stubClient([
      { status: "claimed", refreshToken: null },
      { status: "claimed", refreshToken: null },
      { status: "consumed", refreshToken: "refresh-1" },
    ]);
    const adopt = vi.fn(async () => {});
    const onClaimed = vi.fn();
    const outcome = await runDeviceLogin({
      client,
      code: CODE,
      deviceLabel: "iPhone",
      adopt,
      onClaimed,
      sleep: noSleep,
    });
    expect(outcome).toEqual({ kind: "signedIn" });
    expect(onClaimed).toHaveBeenCalledWith(CLAIM);
    expect(client.redeem).toHaveBeenCalledTimes(3);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(adopt).toHaveBeenCalledWith("refresh-1");
  });

  it("ends on denied without adopting", async () => {
    const adopt = vi.fn(async () => {});
    const outcome = await runDeviceLogin({
      client: stubClient([{ status: "claimed", refreshToken: null }, { status: "denied", refreshToken: null }]),
      code: CODE,
      deviceLabel: "iPhone",
      adopt,
      sleep: noSleep,
    });
    expect(outcome).toEqual({ kind: "denied" });
    expect(adopt).not.toHaveBeenCalled();
  });

  it("ends on expired", async () => {
    const outcome = await runDeviceLogin({
      client: stubClient([{ status: "expired", refreshToken: null }]),
      code: CODE,
      deviceLabel: "iPhone",
      adopt: async () => {},
      sleep: noSleep,
    });
    expect(outcome).toEqual({ kind: "expired" });
  });

  it("treats a 404 on claim as an expired code", async () => {
    const client = stubClient([], new CloudApiError(404, "unknown", "not_found"));
    const outcome = await runDeviceLogin({
      client,
      code: CODE,
      deviceLabel: "iPhone",
      adopt: async () => {},
      sleep: noSleep,
    });
    expect(outcome).toEqual({ kind: "expired" });
    expect(client.redeem).not.toHaveBeenCalled();
  });

  it("treats a 404 while polling as expired", async () => {
    const outcome = await runDeviceLogin({
      client: stubClient([{ status: "claimed", refreshToken: null }, new CloudApiError(404, "unknown")]),
      code: CODE,
      deviceLabel: "iPhone",
      adopt: async () => {},
      sleep: noSleep,
    });
    expect(outcome).toEqual({ kind: "expired" });
  });

  it("rides out a transient network error while polling", async () => {
    const adopt = vi.fn(async () => {});
    const outcome = await runDeviceLogin({
      client: stubClient([new TypeError("Network request failed"), { status: "consumed", refreshToken: "rt" }]),
      code: CODE,
      deviceLabel: "iPhone",
      adopt,
      sleep: noSleep,
    });
    expect(outcome).toEqual({ kind: "signedIn" });
    expect(adopt).toHaveBeenCalledTimes(1);
  });

  it("stops and adopts nothing once cancelled", async () => {
    let cancelled = false;
    const adopt = vi.fn(async () => {});
    const client = stubClient([{ status: "claimed", refreshToken: null }]);
    const outcome = await runDeviceLogin({
      client,
      code: CODE,
      deviceLabel: "iPhone",
      adopt,
      isCancelled: () => cancelled,
      sleep: async () => {
        cancelled = true;
      },
    });
    expect(outcome).toEqual({ kind: "cancelled" });
    expect(client.redeem).toHaveBeenCalledTimes(1);
    expect(adopt).not.toHaveBeenCalled();
  });

  it("reports a failed adoption", async () => {
    const outcome = await runDeviceLogin({
      client: stubClient([{ status: "consumed", refreshToken: "rt" }]),
      code: CODE,
      deviceLabel: "iPhone",
      adopt: async () => {
        throw new Error("refresh rejected");
      },
      sleep: noSleep,
    });
    expect(outcome).toEqual({ kind: "failed", message: "refresh rejected" });
  });
});

/** Lets the flow's fire-and-forget run settle. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("createDeviceLoginFlow", () => {
  it("does not claim a deep-linked code until the user confirms it", async () => {
    const client = stubClient([{ status: "consumed", refreshToken: "rt" }]);
    const adopt = vi.fn(async () => {});
    const flow = createDeviceLoginFlow({
      client,
      adopt,
      deviceLabel: "iPhone",
      initialCode: CODE,
      sleep: noSleep,
    });

    expect(flow.getPhase()).toEqual({ kind: "confirmLink", code: CODE, server: null });
    // A QR the camera happens to see does not bypass the question either.
    flow.scanned(`teamclu://device-login?code=${"Y".repeat(43)}`);
    await flush();
    expect(client.claim).not.toHaveBeenCalled();
    expect(adopt).not.toHaveBeenCalled();

    flow.confirmLink();
    await flush();
    expect(client.claim).toHaveBeenCalledTimes(1);
    expect(client.claim).toHaveBeenCalledWith(CODE, "iPhone");
    expect(adopt).toHaveBeenCalledWith("rt");
  });

  it("holds a linked server in confirmLink and only probes/switches after confirmation", async () => {
    const defaultClient = stubClient([{ status: "consumed", refreshToken: "rt-default" }]);
    const targetClient = stubClient([{ status: "consumed", refreshToken: "rt-private" }]);
    const probeServer = vi.fn(async () => ({ kind: "reachable" as const }));
    const adoptServer = vi.fn(async () => {});
    const createClient = vi.fn(() => targetClient);
    const adopt = vi.fn(async () => {});

    const flow = createDeviceLoginFlow({
      client: defaultClient,
      adopt,
      deviceLabel: "iPhone",
      initialCode: CODE,
      initialServer: "https://teamclu.mx5.cn/",
      currentServer: () => "https://api.teamclu.cn",
      probeServer,
      adoptServer,
      createClient,
      sleep: noSleep,
    });

    expect(flow.getPhase()).toEqual({
      kind: "confirmLink",
      code: CODE,
      server: "https://teamclu.mx5.cn",
    });
    expect(probeServer).not.toHaveBeenCalled();
    expect(adoptServer).not.toHaveBeenCalled();

    flow.confirmLink();
    await flush();
    expect(probeServer).toHaveBeenCalledWith("https://teamclu.mx5.cn");
    expect(adoptServer).toHaveBeenCalledWith("https://teamclu.mx5.cn");
    expect(createClient).toHaveBeenCalledWith("https://teamclu.mx5.cn");
    expect(defaultClient.claim).not.toHaveBeenCalled();
    expect(targetClient.claim).toHaveBeenCalledWith(CODE, "iPhone");
    expect(adopt).toHaveBeenCalledWith("rt-private");
  });

  it("auto-switches server when scanning a QR from another deployment", async () => {
    let activeServer = "https://api.teamclu.cn";
    const defaultClient = stubClient([{ status: "consumed", refreshToken: "rt-default" }]);
    const targetClient = stubClient([{ status: "consumed", refreshToken: "rt-private" }]);
    const probeServer = vi.fn(async () => ({ kind: "reachable" as const }));
    const adoptServer = vi.fn(async (next: string) => {
      activeServer = next;
    });
    const createClient = vi.fn(() => targetClient);
    const adopt = vi.fn(async () => {});

    const flow = createDeviceLoginFlow({
      client: defaultClient,
      adopt,
      deviceLabel: "iPhone",
      currentServer: () => activeServer,
      probeServer,
      adoptServer,
      createClient,
      sleep: noSleep,
    });

    flow.scanned(`https://teamclu.mx5.cn/device-login?code=${CODE}`);
    await flush();
    expect(probeServer).toHaveBeenCalledWith("https://teamclu.mx5.cn");
    expect(adoptServer).toHaveBeenCalledWith("https://teamclu.mx5.cn");
    expect(activeServer).toBe("https://teamclu.mx5.cn");
    expect(targetClient.claim).toHaveBeenCalledWith(CODE, "iPhone");
    expect(adopt).toHaveBeenCalledWith("rt-private");
  });

  it("skips server switch when QR targets the current server", async () => {
    const client = stubClient([{ status: "consumed", refreshToken: "rt" }]);
    const probeServer = vi.fn(async () => ({ kind: "reachable" as const }));
    const adoptServer = vi.fn(async () => {});
    const flow = createDeviceLoginFlow({
      client,
      adopt: async () => {},
      deviceLabel: "iPhone",
      currentServer: () => "https://api.teamclu.cn/",
      probeServer,
      adoptServer,
      sleep: noSleep,
    });

    flow.scanned(`https://api.teamclu.cn/device-login?code=${CODE}`);
    await flush();
    expect(probeServer).not.toHaveBeenCalled();
    expect(adoptServer).not.toHaveBeenCalled();
    expect(client.claim).toHaveBeenCalledWith(CODE, "iPhone");
  });

  it("fails without switching server when /v1/config/public probe fails", async () => {
    const client = stubClient([]);
    const adoptServer = vi.fn(async () => {});
    const flow = createDeviceLoginFlow({
      client,
      adopt: async () => {},
      deviceLabel: "iPhone",
      currentServer: () => "https://api.teamclu.cn",
      probeServer: async () => ({ kind: "badStatus", status: 404 }),
      adoptServer,
      sleep: noSleep,
    });

    flow.scanned(`https://not-teamclu.example/device-login?code=${CODE}`);
    await flush();
    expect(adoptServer).not.toHaveBeenCalled();
    expect(client.claim).not.toHaveBeenCalled();
    expect(flow.getPhase()).toEqual({
      kind: "ended",
      outcome: {
        kind: "failed",
        message: "That server answered with HTTP 404 — it doesn't look like a TeamClu Cloud API.",
      },
    });
  });

  it("does not switch server if disposed while probing", async () => {
    let resolveProbe!: (outcome: { kind: "reachable" }) => void;
    const probePromise = new Promise<{ kind: "reachable" }>((resolve) => {
      resolveProbe = resolve;
    });
    const adoptServer = vi.fn(async () => {});
    const flow = createDeviceLoginFlow({
      client: stubClient([]),
      adopt: async () => {},
      deviceLabel: "iPhone",
      currentServer: () => "https://api.teamclu.cn",
      probeServer: () => probePromise,
      adoptServer,
      sleep: noSleep,
    });

    flow.scanned(`https://teamclu.mx5.cn/device-login?code=${CODE}`);
    flow.dispose();
    resolveProbe({ kind: "reachable" });
    await flush();
    expect(adoptServer).not.toHaveBeenCalled();
  });

  it("never claims a deep-linked code the user backs out of", async () => {
    const client = stubClient([{ status: "consumed", refreshToken: "rt" }]);
    const flow = createDeviceLoginFlow({
      client,
      adopt: async () => {},
      deviceLabel: "iPhone",
      initialCode: CODE,
      sleep: noSleep,
    });
    flow.dispose();
    await flush();
    expect(client.claim).not.toHaveBeenCalled();
  });

  it("claims a scanned code at once, once, and shows the match code while waiting", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = stubClient([{ status: "claimed", refreshToken: null }]);
    const flow = createDeviceLoginFlow({
      client,
      adopt: async () => {},
      deviceLabel: "iPhone",
      sleep: () => gate,
    });
    expect(flow.getPhase()).toEqual({ kind: "scanning", notice: null });

    const qr = `https://api.example.test/device-login?code=${CODE}`;
    flow.scanned(qr);
    flow.scanned(qr);
    await flush();
    expect(client.claim).toHaveBeenCalledTimes(1);
    // CLAIM carries matchCode "47": the waiting phase hands it to the screen.
    expect(flow.getPhase()).toEqual({ kind: "waiting", claim: CLAIM });
    flow.dispose();
    release();
  });

  it("flags a QR code that is not a sign-in code and keeps scanning", () => {
    const client = stubClient([]);
    const flow = createDeviceLoginFlow({ client, adopt: async () => {}, deviceLabel: "iPhone" });
    flow.scanned("https://example.com/menu");
    expect(flow.getPhase()).toEqual({ kind: "scanning", notice: "notDeviceLoginCode" });
    expect(client.claim).not.toHaveBeenCalled();
  });

  it("ends on denied and can scan again", async () => {
    const client = stubClient([{ status: "denied", refreshToken: null }]);
    const flow = createDeviceLoginFlow({
      client,
      adopt: async () => {},
      deviceLabel: "iPhone",
      sleep: noSleep,
    });
    flow.scanned(`teamclu://device-login?code=${CODE}`);
    await flush();
    expect(flow.getPhase()).toEqual({ kind: "ended", outcome: { kind: "denied" } });
    flow.scanAgain();
    expect(flow.getPhase()).toEqual({ kind: "scanning", notice: null });
  });
});
