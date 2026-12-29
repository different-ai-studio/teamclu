import * as React from "react"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { AppSidePanel } from "@/components/apps/AppSidePanel"
import { useUIStore } from "@/stores/ui"
import { useAppsStore } from "@/stores/apps-store"
import { registerDynamicUISessionSender } from "@/lib/dynamic-ui/action-bridge"

describe("AppSidePanel (#2816)", () => {
  beforeEach(() => {
    useUIStore.setState({ appSidePanel: null })
    useAppsStore.setState({ items: [] })
  })

  it("renders fallback surface and relays panel actions back to the active session", async () => {
    const sent: string[] = []
    const unregister = registerDynamicUISessionSender("sess-42", (text) => {
      sent.push(text)
    })

    render(
      <AppSidePanel
        target={{
          appSlug: "crm",
          viewId: "customer-detail",
          title: "华东科技 · 客户详情",
          params: { customerId: "C-1024" },
          sessionId: "sess-42",
        }}
      />,
    )

    expect(screen.getByTestId("app-side-panel")).toBeInTheDocument()
    expect(screen.getByText("crm/customer-detail")).toBeInTheDocument()
    expect(screen.getByText(/C-1024/)).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("app-side-panel-send-action-btn"))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toContain("[App操作:crm/customer-detail]")
    expect(sent[0]).toContain("C-1024")
    expect(screen.getByTestId("app-side-panel-action-status")).toHaveTextContent("panel_confirm")

    unregister()
  })

  it("renders single-instance sandboxed iframe when resolvedUrl is set", () => {
    render(
      <AppSidePanel
        target={{
          appSlug: "crm",
          viewId: "customer-detail",
          title: "客户详情",
          params: { customerId: "C-1024" },
          sessionId: "sess-42",
          resolvedUrl: "https://crm.apps.teamclu.cn/views/customer-detail?embed=1",
        }}
      />,
    )

    const frame = screen.getByTestId("app-side-panel-frame") as HTMLIFrameElement
    expect(frame.tagName).toBe("IFRAME")
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms allow-same-origin")
    expect(frame.src).toContain("https://crm.apps.teamclu.cn/views/customer-detail?embed=1#tc_nonce=")
  })
})
