import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"

const { startDeviceLogin, getDeviceLogin, decideDeviceLogin, getEffectiveServerConfigSync } = vi.hoisted(() => ({
  startDeviceLogin: vi.fn(),
  getDeviceLogin: vi.fn(),
  decideDeviceLogin: vi.fn(),
  getEffectiveServerConfigSync: vi.fn<() => { cloudApiUrl?: string }>(() => ({})),
}))

vi.mock("@/lib/backend", () => ({
  getBackend: () => ({ auth: { startDeviceLogin, getDeviceLogin, decideDeviceLogin } }),
}))

vi.mock("@/lib/config/server-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config/server-config")>()
  return {
    ...actual,
    getEffectiveServerConfigSync: () => getEffectiveServerConfigSync(),
  }
})

vi.mock("qrcode.react", () => ({
  QRCodeSVG: ({ value }: { value: string }) => <svg data-testid="qr-svg" data-value={value} />,
}))

const { DeviceLoginDialog, DEVICE_LOGIN_POLL_MS, buildDeviceLoginQrValue, nextDeviceLoginView } =
  await import("../DeviceLoginDialog")

const TICKET = { id: "l1", qr: "teamclu://device-login?code=abc", expiresAt: "2026-12-12T00:02:00Z" }

async function flush() {
  await act(async () => {
    await Promise.resolve()
  })
}

async function tick() {
  await act(async () => {
    vi.advanceTimersByTime(DEVICE_LOGIN_POLL_MS)
    await Promise.resolve()
  })
  await flush()
}

describe("nextDeviceLoginView", () => {
  it("maps each server status to a view", () => {
    const qr = { kind: "qr" as const, ticket: TICKET }
    const at = (status: any, deviceLabel: string | null = null) =>
      nextDeviceLoginView(qr, TICKET, { status, deviceLabel, expiresAt: "t" })
    expect(at("pending")).toBe(qr)
    expect(at("claimed", "iPhone")).toEqual({ kind: "confirm", ticket: TICKET, deviceLabel: "iPhone" })
    expect(at("approved", "iPhone")).toEqual({ kind: "approved", deviceLabel: "iPhone" })
    expect(at("consumed", "iPhone")).toEqual({ kind: "done", deviceLabel: "iPhone" })
    expect(at("denied")).toEqual({ kind: "denied" })
    expect(at("expired")).toEqual({ kind: "expired" })
  })
})

describe("buildDeviceLoginQrValue", () => {
  it("embeds the active Cloud API URL into both web and app-scheme payloads", () => {
    expect(buildDeviceLoginQrValue("teamclu://device-login?code=abc", "https://teamclu.mx5.cn/")).toBe(
      "teamclu://device-login?code=abc&server=https%3A%2F%2Fteamclu.mx5.cn",
    )
    expect(
      buildDeviceLoginQrValue("https://teamclu.mx5.cn/device-login?code=abc", "https://teamclu.mx5.cn"),
    ).toBe("https://teamclu.mx5.cn/device-login?code=abc&server=https%3A%2F%2Fteamclu.mx5.cn")
    // Overrides a stale/internal server query parameter with the desktop's actual Cloud API URL.
    expect(
      buildDeviceLoginQrValue(
        "https://teamclu.mx5.cn/device-login?code=abc&server=http%3A%2F%2F127.0.0.1%3A9000",
        "https://teamclu.mx5.cn",
      ),
    ).toBe("https://teamclu.mx5.cn/device-login?code=abc&server=https%3A%2F%2Fteamclu.mx5.cn")
  })

  it("leaves the payload untouched when no valid http(s) Cloud API URL is configured", () => {
    expect(buildDeviceLoginQrValue("teamclu://device-login?code=abc", undefined)).toBe(
      "teamclu://device-login?code=abc",
    )
    expect(buildDeviceLoginQrValue("teamclu://device-login?code=abc", "not-a-url")).toBe(
      "teamclu://device-login?code=abc",
    )
  })
})

describe("DeviceLoginDialog", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    getEffectiveServerConfigSync.mockReset().mockReturnValue({})
    startDeviceLogin.mockReset().mockResolvedValue(TICKET)
    getDeviceLogin.mockReset()
    decideDeviceLogin.mockReset().mockResolvedValue({ status: "approved", mismatch: false })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("embeds the configured Cloud API server URL in the rendered QR code", async () => {
    getEffectiveServerConfigSync.mockReturnValue({ cloudApiUrl: "https://teamclu.mx5.cn/" })
    startDeviceLogin.mockResolvedValue({
      ...TICKET,
      qr: "https://teamclu.mx5.cn/device-login?code=abc",
    })
    getDeviceLogin.mockResolvedValue({ status: "pending", deviceLabel: null, expiresAt: "t" })
    render(<DeviceLoginDialog open onOpenChange={() => {}} />)
    await flush()
    expect(screen.getByTestId("qr-svg").getAttribute("data-value")).toBe(
      "https://teamclu.mx5.cn/device-login?code=abc&server=https%3A%2F%2Fteamclu.mx5.cn",
    )
  })

  it("shows the QR code, asks to confirm the phone that scanned it, and approves", async () => {
    getDeviceLogin.mockResolvedValue({ status: "pending", deviceLabel: null, expiresAt: "t" })
    render(<DeviceLoginDialog open onOpenChange={() => {}} />)
    await flush()
    expect(screen.getByTestId("qr-svg").getAttribute("data-value")).toBe(TICKET.qr)

    getDeviceLogin.mockResolvedValue({ status: "claimed", deviceLabel: "iPhone", expiresAt: "t" })
    await tick()
    expect(screen.getByText(/iPhone/)).toBeTruthy()

    const approve = screen.getByTestId("device-login-approve") as HTMLButtonElement
    expect(approve.disabled).toBe(true)
    fireEvent.change(screen.getByTestId("device-login-match"), { target: { value: "4a2" } })
    expect((screen.getByTestId("device-login-match") as HTMLInputElement).value).toBe("42")
    expect(approve.disabled).toBe(false)
    fireEvent.click(approve)
    await flush()
    expect(decideDeviceLogin).toHaveBeenCalledWith("l1", true, "42")

    getDeviceLogin.mockResolvedValue({ status: "consumed", deviceLabel: "iPhone", expiresAt: "t" })
    await tick()
    expect(screen.queryByTestId("device-login-approve")).toBeNull()
    expect(getDeviceLogin).toHaveBeenCalledWith("l1")
  })

  it("a wrong number cancels the login and offers a new code", async () => {
    getDeviceLogin.mockResolvedValue({ status: "claimed", deviceLabel: "iPhone", expiresAt: "t" })
    decideDeviceLogin.mockResolvedValue({ status: "denied", mismatch: true })
    render(<DeviceLoginDialog open onOpenChange={() => {}} />)
    await flush()
    await tick()
    fireEvent.change(screen.getByTestId("device-login-match"), { target: { value: "13" } })
    fireEvent.click(screen.getByTestId("device-login-approve"))
    await flush()
    expect(screen.queryByTestId("device-login-approve")).toBeNull()
    expect(screen.getByRole("button", { name: /重新生成二维码|New QR code|deviceLogin.refresh/ })).toBeTruthy()
  })

  it("offers a new code once the login has expired", async () => {
    getDeviceLogin.mockResolvedValue({ status: "expired", deviceLabel: null, expiresAt: "t" })
    render(<DeviceLoginDialog open onOpenChange={() => {}} />)
    await flush()
    await tick()
    expect(screen.queryByTestId("qr-svg")).toBeNull()

    startDeviceLogin.mockResolvedValue({ ...TICKET, id: "l2" })
    fireEvent.click(screen.getByRole("button", { name: /重新生成二维码|New QR code|deviceLogin.refresh/ }))
    await flush()
    expect(startDeviceLogin).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId("qr-svg")).toBeTruthy()
  })
})
