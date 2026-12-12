import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"

const { startDeviceLogin, getDeviceLogin, decideDeviceLogin } = vi.hoisted(() => ({
  startDeviceLogin: vi.fn(),
  getDeviceLogin: vi.fn(),
  decideDeviceLogin: vi.fn(),
}))

vi.mock("@/lib/backend", () => ({
  getBackend: () => ({ auth: { startDeviceLogin, getDeviceLogin, decideDeviceLogin } }),
}))

vi.mock("qrcode.react", () => ({
  QRCodeSVG: ({ value }: { value: string }) => <svg data-testid="qr-svg" data-value={value} />,
}))

const { DeviceLoginDialog, DEVICE_LOGIN_POLL_MS, nextDeviceLoginView } = await import("../DeviceLoginDialog")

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

describe("DeviceLoginDialog", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    startDeviceLogin.mockReset().mockResolvedValue(TICKET)
    getDeviceLogin.mockReset()
    decideDeviceLogin.mockReset().mockResolvedValue(undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("shows the QR code, asks to confirm the phone that scanned it, and approves", async () => {
    getDeviceLogin.mockResolvedValue({ status: "pending", deviceLabel: null, expiresAt: "t" })
    render(<DeviceLoginDialog open onOpenChange={() => {}} />)
    await flush()
    expect(screen.getByTestId("qr-svg").getAttribute("data-value")).toBe(TICKET.qr)

    getDeviceLogin.mockResolvedValue({ status: "claimed", deviceLabel: "iPhone", expiresAt: "t" })
    await tick()
    expect(screen.getByText(/iPhone/)).toBeTruthy()

    fireEvent.click(screen.getByTestId("device-login-approve"))
    await flush()
    expect(decideDeviceLogin).toHaveBeenCalledWith("l1", true)

    getDeviceLogin.mockResolvedValue({ status: "consumed", deviceLabel: "iPhone", expiresAt: "t" })
    await tick()
    expect(screen.queryByTestId("device-login-approve")).toBeNull()
    expect(getDeviceLogin).toHaveBeenCalledWith("l1")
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
