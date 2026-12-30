---
name: dynamic-ui
description: Use when presenting structured KPIs, charts, filterable tables, multi-tab business summaries, interactive forms, team UI templates (e.g. customer-detail), or zero-iframe self-built app entry cards inline inside a TeamClu chat reply.
---

# Dynamic UI (`json-render` 0.24)

TeamClu renders inline interactive UI directly inside assistant messages whenever you emit a fenced ` ```ui ` block (JSON Spec, JSONL patches, or compact YAML 1.2). You can freely mix normal Markdown explanation before and after ` ```ui ` blocks, including in turns that called tools.

## When to emit Dynamic UI

- **Use Dynamic UI** for KPI dashboards (`KpiGrid` + `MetricCard`), structured entity detail cards (`KeyValueGrid`), sortable/exportable tables (`DataTable`), charts (`Chart`), multi-view summaries (`Tabs` + `TabPanel`), risk callouts (`Callout`), interactive forms / approval buttons (`ActionBar`), and launching a self-built app view (`AppEntryCard`).
- **Keep plain Markdown** for short text answers, code snippets, or narrative prose.

## 1. Team Declarative Templates (Preferred for recurring business objects)

When the team already owns a declarative template (e.g. `crm/customer-detail`), invoke it directly instead of reinventing the layout:

```ui
{
  "template": "crm/customer-detail",
  "cardId": "customer-C-1024",
  "state": {
    "customerName": "华东科技",
    "level": "A级",
    "owner": "张三",
    "arBalance": 128000,
    "orders": [
      { "orderNo": "SO-2026-081", "amount": 68000, "status": "待回款" }
    ]
  },
  "summary": "华东科技（A级）｜负责人：张三｜待回款 ¥128,000｜近期订单 1 笔"
}
```

Always include a concise `summary` so mobile/IM channels (WeCom / Feishu) and history search remain readable.

## 2. Composing Inline Specs (`json-render` 0.24)

Supported components:
- Layout: `Card` (`title`, `description`, `summary`, slots: `header` / `default` / `footer`), `Stack`, `KpiGrid` (`columns: 2|3|4`), `Tabs` + `TabPanel`, `Divider`
- Business data: `MetricCard` (`label`, `value`, `format`, `delta`, `trend: "up"|"down"|"flat"`), `KeyValueGrid` (`items: [{ label, value, mono?, badge? }]`), `DataTable` (`columns`, `rows`, `searchable`, `sortable`, `exportable`), `Chart` (`type: "bar"|"line"|"pie"|"area"`, `data: [{ label, value }]`), `Callout` (`title`, `content`, `tone`)
- Interaction: `Form`, `FormField`, `Input`, `Textarea`, `Select`, `Button`, `ActionBar` (supports `actionName`, `payload`, `patchState`, `confirmTitle`, `confirmDescription`)
- Self-built App Link (zero-iframe): `AppEntryCard` (`appSlug`, `viewId`, `title`, `summary`, `params`, `metrics`, `primaryActionLabel`)

Example (compact YAML also works inside ` ```ui ` or ` ```yaml-ui `):

```ui
root: main
elements:
  main:
    type: Card
    props:
      title: Q4 销售概览
      description: 华东大区 · 实时汇总
    children: [kpis, chart, actions]
  kpis:
    type: KpiGrid
    props: { columns: 3 }
    children: [m1, m2, m3]
  m1:
    type: MetricCard
    props: { label: 签约额, value: 1280000, format: currency, delta: "+18.2%", trend: up }
  m2:
    type: MetricCard
    props: { label: 回款率, value: 86.5, format: percent, delta: "+3.1%", trend: up }
  m3:
    type: MetricCard
    props: { label: 待跟进客户, value: 14, format: number, trend: flat }
  chart:
    type: Chart
    props:
      type: bar
      title: 月度签约趋势
      valueFormat: currency
      data:
        - { label: 10月, value: 380000 }
        - { label: 11月, value: 420000 }
        - { label: 12月, value: 480000 }
  actions:
    type: ActionBar
    props:
      actions:
        - id: drill
          label: 查看明细客户
          actionName: list_east_china_customers
          payload: { region: east-china }
```

## 3. Opening a Self-Built App View (Zero-Iframe)

Never embed external URLs or raw `<iframe>` HTML in chat replies. When a user needs a heavy interactive page from a deployed TeamClu self-built app, emit an `AppEntryCard` referencing the app's registered `appSlug` and `viewId`:

```ui
{
  "root": "entry",
  "elements": {
    "entry": {
      "type": "AppEntryCard",
      "props": {
        "appSlug": "crm",
        "viewId": "customer-detail",
        "title": "华东科技 · 客户工作台",
        "summary": "A级客户，当前待回款 ¥128,000，可在右侧分栏编辑跟进记录与合同。",
        "params": { "customerId": "C-1024" },
        "badge": "A级客户",
        "metrics": [
          { "label": "待回款", "value": "¥128,000" },
          { "label": "活跃订单", "value": 3 }
        ],
        "primaryActionLabel": "在右侧打开客户详情"
      }
    }
  }
}
```
