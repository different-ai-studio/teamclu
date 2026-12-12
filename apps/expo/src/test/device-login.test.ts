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
  deviceLoginRouteForLink,
  parseDeviceLoginCode,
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
    expect(deviceLoginRouteForLink("teamclu://session/abc")).toBeNull();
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

const CLAIM: DeviceLoginClaim = {
  claimToken: CLAIM_TOKEN,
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
