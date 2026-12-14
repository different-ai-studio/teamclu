import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"

const { service, openExternalUrl } = vi.hoisted(() => ({
  service: { status: vi.fn(), authorize: vi.fn(), sendUnlinkCode: vi.fn(), unlink: vi.fn() },
  openExternalUrl: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}))
vi.mock("@/stores/auth-store", () => ({
  useAuthStore: (select: (state: { session: { user: { id: string } } }) => unknown) =>
    select({ session: { user: { id: "teamclu-account" } } }),
}))
vi.mock("@/lib/backend", () => ({ getBackend: () => ({ auth: { wecomLink: service } }) }))
vi.mock("@/lib/utils", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/utils")>(),
  openExternalUrl,
}))

import { WecomAccountLinkCard } from "../WecomAccountLinkCard"

beforeEach(() => {
  vi.resetAllMocks()
})

it("opens WeCom QR sign-in and reads the binding when the user returns", async () => {
  const url = "https://login.work.weixin.qq.com/wwlogin/sso/login"
  service.status.mockResolvedValueOnce({ enabled: true, binding: null })
  service.authorize.mockResolvedValue({ url })
  render(<WecomAccountLinkCard />)

  fireEvent.click(await screen.findByRole("button", { name: "Link WeCom" }))
  await waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith(url))
  expect(await screen.findByText("Scan in WeCom and finish linking in your browser.")).toBeInTheDocument()

  service.status.mockResolvedValue({
    enabled: true,
    binding: { companyName: "Example Company", maskedMemberId: "••••1234", linkedAt: "2026-12-13T04:00:00Z" },
  })
  fireEvent(window, new Event("focus"))
  expect(await screen.findByRole("button", { name: "Unlink" })).toBeInTheDocument()
  expect(screen.getByRole("status")).toHaveTextContent("Example Company · ••••1234")
})

it("requires a verification code before unlinking the account", async () => {
  service.status.mockResolvedValue({
    enabled: true,
    binding: { companyName: "Example Company", maskedMemberId: "••••1234", linkedAt: "2026-12-13T04:00:00Z" },
  })
  service.sendUnlinkCode.mockResolvedValue({ flowId: "flow", challengeId: "challenge", maskedEmail: "a•••@example.test" })
  service.unlink.mockResolvedValue(undefined)
  render(<WecomAccountLinkCard />)

  fireEvent.click(await screen.findByRole("button", { name: "Unlink" }))
  const input = await screen.findByRole("textbox")
  const confirm = screen.getByRole("button", { name: "Confirm unlink" })
  expect(confirm).toBeDisabled()
  fireEvent.change(input, { target: { value: "111111" } })
  fireEvent.click(confirm)

  expect(await screen.findByRole("button", { name: "Link WeCom" })).toBeInTheDocument()
  expect(service.unlink).toHaveBeenCalledWith({ flowId: "flow", challengeId: "challenge", code: "111111" })
})

it("explains that organization owners cannot link instead of offering the button", async () => {
  service.status.mockResolvedValue({ enabled: true, binding: null, restriction: "owner" })
  render(<WecomAccountLinkCard />)

  expect(await screen.findByRole("status")).toHaveTextContent("Organization owners can't link WeCom.")
  expect(screen.queryByRole("button", { name: "Link WeCom" })).not.toBeInTheDocument()
})
