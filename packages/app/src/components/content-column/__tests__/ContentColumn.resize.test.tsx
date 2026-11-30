import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { useTabsStore } from "@/stores/tabs"
import { useUIStore } from "@/stores/ui"

vi.mock("@/components/FileEditor", () => ({
  FileContentViewer: () => null,
}))

vi.mock("@/components/tab-bar/TabBar", () => ({
  TabBar: () => null,
}))

vi.mock("@/components/tab-bar/TabContentRenderer", () => ({
  TabContentRenderer: () => null,
}))

vi.mock("@/components/tab-bar/WebViewToolbar", () => ({
  WebViewToolbar: () => null,
}))

vi.mock("@/components/tab-bar/FindInPageBar", () => ({
  FindInPageBar: () => null,
}))

vi.mock("@/components/content-column/PreviewTabContent", () => ({
  PreviewTabContent: () => null,
}))

import { ContentColumn } from "../ContentColumn"

const tab = {
  id: "tab-1",
  type: "preview" as const,
  target: "preview:notes.md",
  label: "notes.md",
  dirty: false,
}

describe("ContentColumn resize", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-content-column-resizing")
    useUIStore.setState({ contentColumnMode: "half", contentColumnRatio: 0.5, sidebarFilter: { kind: "all" } })
    useTabsStore.setState({ tabs: [tab], activeTabId: tab.id, _lastActiveTabId: null })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 1000,
      right: 1000,
      left: 0,
      top: 0,
      bottom: 600,
      height: 600,
      x: 0,
      y: 0,
      toJSON() {
        return {}
      },
    } as DOMRect)
  })

  it("drags the preview wider without selecting text on either side", () => {
    render(<ContentColumn />)
    const handle = screen.getByTestId("content-column-resize")

    expect(fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 500 })).toBe(false)
    expect(document.documentElement).toHaveAttribute("data-content-column-resizing", "")

    const select = new Event("selectstart", { bubbles: true, cancelable: true })
    document.dispatchEvent(select)
    expect(select.defaultPrevented).toBe(true)

    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400 })
    expect(useUIStore.getState().contentColumnRatio).toBeCloseTo(0.6)

    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 400 })
    expect(document.documentElement.hasAttribute("data-content-column-resizing")).toBe(false)

    const after = new Event("selectstart", { bubbles: true, cancelable: true })
    document.dispatchEvent(after)
    expect(after.defaultPrevented).toBe(false)
  })
})
