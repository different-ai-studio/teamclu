import * as React from "react"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import type { Spec } from "@json-render/core"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: string) => fallback ?? _k,
  }),
}))

import { DynamicUIMessage } from "@/lib/dynamic-ui/DynamicUI"
import {
  parseDynamicUISegments,
  parseStreamingUITree,
  summarizeDynamicUISpec,
} from "@/lib/dynamic-ui/streaming"
import { useUIStore } from "@/stores/ui"
import { useUiTemplatesStore } from "@/stores/ui-templates-store"
import { useDynamicUICardStateStore } from "@/lib/dynamic-ui/card-state-store"

const sampleSpec: Spec = {
  root: "card",
  elements: {
    card: {
      type: "Card",
      props: { title: "登录", description: "请输入账号" },
      children: ["stack"],
    },
    stack: {
      type: "Stack",
      props: { direction: "column", gap: "md" },
      children: ["field", "submit"],
    },
    field: {
      type: "FormField",
      props: { label: "邮箱", name: "email", required: true },
      children: ["email-input"],
    },
    "email-input": {
      type: "Input",
      props: { type: "email", placeholder: "you@example.com", valuePath: "/email" },
    },
    submit: {
      type: "Button",
      props: { label: "提交", variant: "default" },
    },
  },
}

describe("DynamicUIMessage rendering (json-render 0.24)", () => {
  beforeEach(() => {
    useUIStore.setState({ appSidePanel: null })
    useUiTemplatesStore.setState({ bySlug: {}, loadedTeamId: null })
    useDynamicUICardStateStore.setState({ byCardId: {} })
  })

  it("mounts a Spec and renders catalog components without crashing", () => {
    render(<DynamicUIMessage tree={sampleSpec} />)

    expect(screen.getByText("登录")).toBeInTheDocument()
    expect(screen.getByText("请输入账号")).toBeInTheDocument()
    expect(screen.getByText("邮箱")).toBeInTheDocument()
    expect(screen.getByText("提交")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("you@example.com")).toBeInTheDocument()
  })

  it("supports two-way state binding on the Input (useStateBinding)", () => {
    render(<DynamicUIMessage tree={sampleSpec} />)

    const input = screen.getByPlaceholderText("you@example.com") as HTMLInputElement
    fireEvent.change(input, { target: { value: "a@b.com" } })
    expect(input.value).toBe("a@b.com")
  })

  it("renders nothing for a null tree when not loading", () => {
    const { container } = render(<DynamicUIMessage tree={null} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("renders enterprise components (KpiGrid, MetricCard, KeyValueGrid, Chart, DataTable, Tabs, Callout) with zero iframes", () => {
    const enterpriseSpec: Spec = {
      root: "root",
      elements: {
        root: {
          type: "Card",
          props: { title: "华东科技 · 客户概览", description: "CRM 实时聚合" },
          children: ["kpis", "tabs", "callout"],
        },
        kpis: {
          type: "KpiGrid",
          props: { columns: 2 },
          children: ["m1", "m2"],
        },
        m1: {
          type: "MetricCard",
          props: { label: "年度签约额", value: 1280000, format: "currency", delta: "+18.2%", trend: "up" },
        },
        m2: {
          type: "MetricCard",
          props: { label: "回款率", value: 86.5, format: "percent", delta: "+2.4%", trend: "up" },
        },
        tabs: {
          type: "Tabs",
          props: {
            defaultTab: "profile",
            tabs: [
              { id: "profile", label: "档案信息" },
              { id: "orders", label: "近期订单", badge: "2" },
            ],
          },
          children: ["p1", "p2"],
        },
        p1: {
          type: "TabPanel",
          props: { tabId: "profile" },
          children: ["kv", "chart"],
        },
        kv: {
          type: "KeyValueGrid",
          props: {
            items: [
              { label: "客户编号", value: "C-1024", mono: true, badge: "A级" },
              { label: "负责人", value: "张三" },
            ],
          },
        },
        chart: {
          type: "Chart",
          props: {
            type: "bar",
            title: "季度营收",
            data: [
              { label: "Q1", value: 300000 },
              { label: "Q2", value: 450000 },
            ],
          },
        },
        p2: {
          type: "TabPanel",
          props: { tabId: "orders" },
          children: ["tbl"],
        },
        tbl: {
          type: "DataTable",
          props: {
            title: "订单明细",
            searchable: true,
            sortable: true,
            columns: [
              { key: "no", label: "订单号" },
              { key: "amount", label: "金额", format: "currency", align: "right" },
            ],
            rows: [
              { no: "SO-1001", amount: 68000 },
              { no: "SO-1002", amount: 120000 },
            ],
          },
        },
        callout: {
          type: "Callout",
          props: { title: "回款提醒", content: "SO-1001 将于 3 天后到期", tone: "warning" },
        },
      },
    }

    const { container } = render(<DynamicUIMessage tree={enterpriseSpec} />)
    expect(container.querySelectorAll("iframe")).toHaveLength(0)
    expect(screen.getByText("华东科技 · 客户概览")).toBeInTheDocument()
    expect(screen.getByText("C-1024")).toBeInTheDocument()
    expect(screen.getByTestId("dynamic-ui-chart")).toBeInTheDocument()
    expect(screen.getByTestId("dynamic-ui-callout")).toBeInTheDocument()

    // Switch tab to orders & filter DataTable
    fireEvent.click(screen.getByRole("tab", { name: /近期订单/ }))
    expect(screen.getByText("SO-1001")).toBeInTheDocument()
    expect(screen.getByText("SO-1002")).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText("筛选..."), { target: { value: "1002" } })
    expect(screen.queryByText("SO-1001")).not.toBeInTheDocument()
    expect(screen.getByText("SO-1002")).toBeInTheDocument()
  })

  it("dispatches ActionBar user actions back to session and supports confirmation guard", async () => {
    const onSend = vi.fn()
    const spec: Spec = {
      root: "card",
      elements: {
        card: {
          type: "Card",
          props: { title: "审批动作" },
          children: ["bar"],
        },
        bar: {
          type: "ActionBar",
          props: {
            actions: [
              {
                id: "approve",
                label: "批准报价",
                actionName: "approve_quote",
                payload: { quoteId: "Q-88" },
                patchState: { approved: true },
                confirmTitle: "确认批准报价 Q-88？",
              },
            ],
          },
        },
      },
    }

    render(<DynamicUIMessage tree={spec} cardId="quote-88" onSendActionMessage={onSend} />)
    fireEvent.click(screen.getByRole("button", { name: "批准报价" }))
    expect(screen.getByTestId("dynamic-ui-confirm-banner")).toBeInTheDocument()
    expect(onSend).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "确认执行" }))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(onSend.mock.calls[0][0]).toContain("approve_quote")
    expect(onSend.mock.calls[0][0]).toContain("Q-88")
    expect(useDynamicUICardStateStore.getState().byCardId["quote-88"]).toEqual({ approved: true })
  })

  it("opens single-instance right AppSidePanel when clicking zero-iframe AppEntryCard (#2816)", async () => {
    const spec: Spec = {
      root: "entry",
      elements: {
        entry: {
          type: "AppEntryCard",
          props: {
            appSlug: "crm",
            viewId: "customer-detail",
            title: "华东科技 · CRM 工作台",
            summary: "A级客户，可在右侧分栏编辑跟进记录",
            params: { customerId: "C-1024" },
            metrics: [{ label: "待回款", value: "¥128,000" }],
          },
        },
      },
    }

    const { container } = render(<DynamicUIMessage tree={spec} sessionId="sess-1" />)
    expect(container.querySelectorAll("iframe")).toHaveLength(0)
    fireEvent.click(screen.getByTestId("app-entry-card-open-btn"))

    await waitFor(() => {
      expect(useUIStore.getState().appSidePanel).toMatchObject({
        appSlug: "crm",
        viewId: "customer-detail",
        params: { customerId: "C-1024" },
        sessionId: "sess-1",
      })
    })
  })

  it("resolves and renders team declarative template invocations (#2815)", () => {
    useUiTemplatesStore.getState().registerLocalTemplate({
      id: "tpl-1",
      teamId: "team-1",
      slug: "crm/customer-detail",
      name: "客户详情",
      description: "标准客户详情卡片",
      inputSchema: {},
      specTemplate: {
        root: "card",
        elements: {
          card: {
            type: "Card",
            props: { title: { $state: "/customerName" } as unknown as string },
            children: ["kv"],
          },
          kv: {
            type: "KeyValueGrid",
            props: {
              items: [
                { label: "客户等级", value: { $state: "/level" } as unknown as string },
              ],
            },
          },
        },
      },
      version: 1,
      visibility: "team",
      updatedAt: "2026-12-30T00:00:00Z",
    })

    render(
      <DynamicUIMessage
        tree={null}
        templateRef={{
          template: "crm/customer-detail",
          state: { customerName: "华东科技有限公司", level: "A级战略客户" },
          summary: "华东科技有限公司（A级战略客户）",
        }}
      />,
    )

    expect(screen.getByText("华东科技有限公司")).toBeInTheDocument()
    expect(screen.getByText("A级战略客户")).toBeInTheDocument()
  })

  it("renders partner-managed declarative UI templates and prevents read-only deletion (#2933)", async () => {
    useUiTemplatesStore.getState().registerLocalTemplate({
      id: "partner:betly:pack-1:betly/store-daily-kpi",
      teamId: "team-betly-1",
      slug: "betly/store-daily-kpi",
      name: "门店日报 KPI",
      description: "Betly 托管日报卡片",
      inputSchema: {},
      specTemplate: {
        root: "main",
        elements: {
          main: {
            type: "Card",
            props: { title: "香蕉攀岩 · 门店日报" },
            children: ["kv"],
          },
          kv: {
            type: "KeyValueGrid",
            props: {
              items: [
                { label: "门店", value: { $state: "/storeName" } },
                { label: "客流", value: { $state: "/checkins" } },
              ],
            },
          },
        },
      },
      boundSkillOrApi: "dynamic-query",
      version: 1,
      visibility: "org",
      managedByPartner: "betly",
      packSlug: "betly-core",
      updatedAt: new Date().toISOString(),
    })

    const { container } = render(
      <DynamicUIMessage
        tree={null}
        templateRef={{
          template: "betly/store-daily-kpi",
          state: { storeName: "深圳福田店", checkins: "428" },
          summary: "深圳福田店今日客流 428 人次",
        }}
      />,
    )

    expect(screen.getByText("香蕉攀岩 · 门店日报")).toBeInTheDocument()
    expect(screen.getByText("深圳福田店")).toBeInTheDocument()
    expect(screen.getByText("428")).toBeInTheDocument()
    expect(container.querySelector("iframe")).toBeNull()

    await expect(
      useUiTemplatesStore.getState().deleteTemplate("team-betly-1", "betly/store-daily-kpi"),
    ).rejects.toThrow(/read-only/)
    expect(useUiTemplatesStore.getState().getTemplate("betly/store-daily-kpi")?.managedByPartner).toBe("betly")
  })
})

describe("dynamic-ui streaming & segment parser (json-render 0.24)", () => {
  it("splits mixed Markdown + inline ```ui YAML block cleanly", () => {
    const msg = [
      "已为你查询到华东区 Q4 汇总：",
      "",
      "```ui",
      "root: main",
      "elements:",
      "  main:",
      "    type: Card",
      "    props:",
      "      title: Q4 汇总",
      "```",
      "",
      "如需明细请告诉我。",
    ].join("\n")

    const segs = parseDynamicUISegments(msg, false)
    expect(segs).toHaveLength(3)
    expect(segs[0].kind).toBe("text")
    expect(segs[1].kind).toBe("ui")
    if (segs[1].kind === "ui") {
      expect(segs[1].format).toBe("yaml")
      expect(segs[1].spec?.root).toBe("main")
    }
    expect(segs[2].kind).toBe("text")
  })

  it("compiles JSONL patch streams via @json-render/core createSpecStreamCompiler", () => {
    const msg = [
      "```ui",
      '{"op":"add","path":"/root","value":"box"}',
      '{"op":"add","path":"/elements/box","value":{"type":"Card","props":{"title":"流式补丁"}}}',
      "```",
    ].join("\n")

    const parsed = parseStreamingUITree(msg)
    expect(parsed.tree?.root).toBe("box")
    expect(parsed.elementCount).toBe(1)
    expect(summarizeDynamicUISpec(parsed.tree!)).toContain("流式补丁")
  })

  it("parses template invocations inside ```ui fences", () => {
    const msg = '```ui\n{"template":"crm/customer-detail","state":{"customerName":"ACME"},"summary":"ACME summary"}\n```'
    const segs = parseDynamicUISegments(msg, false)
    expect(segs).toHaveLength(1)
    expect(segs[0].kind).toBe("ui")
    if (segs[0].kind === "ui") {
      expect(segs[0].format).toBe("template")
      expect(segs[0].templateRef?.template).toBe("crm/customer-detail")
    }
  })
})
