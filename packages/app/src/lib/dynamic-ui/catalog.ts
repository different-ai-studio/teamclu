import { z } from "zod"
import { schema } from "@json-render/react"

/**
 * 定义可供 AI 使用的组件目录（`@json-render/react` 0.24）。
 * 基于项目现有 shadcn/ui + Editorial Calm 设计体系，覆盖：
 * - 基础布局与表单（Card / Stack / KpiGrid / Tabs / Form / FormField / Input / Textarea / Select / Button / Text / Badge / Divider）
 * - 企业高频业务组件（MetricCard / KeyValueGrid / DataTable / Chart / Callout / ActionBar）
 * - 自建应用原生入口卡（AppEntryCard — 聊天流零 iframe，点击在右侧单实例分栏直达自建应用）
 */
function buildCatalog() {
  return schema.createCatalog({
    components: {
      // ── 布局与容器 ──────────────────────────────────────────────
      Card: {
        props: z.object({
          title: z.string().optional().describe("卡片标题"),
          description: z.string().optional().describe("卡片描述"),
          summary: z.string().optional().describe("用于快照与 IM 降级的摘要文本"),
        }),
        slots: ["default", "header", "footer"],
        description: "卡片容器，用于分组相关内容",
      },

      Stack: {
        props: z.object({
          direction: z.enum(["row", "column"]).optional().describe("排列方向"),
          gap: z.enum(["sm", "md", "lg"]).optional().describe("间距大小"),
          align: z.enum(["start", "center", "end", "stretch"]).optional().describe("交叉轴对齐"),
          justify: z.enum(["start", "center", "end", "between", "around"]).optional().describe("主轴对齐"),
          wrap: z.boolean().optional().describe("是否允许换行"),
        }),
        slots: ["default"],
        description: "弹性布局容器",
      },

      KpiGrid: {
        props: z.object({
          columns: z.union([z.literal(2), z.literal(3), z.literal(4)]).optional().describe("列数（2/3/4）"),
        }),
        slots: ["default"],
        description: "多列 KPI 指标网格容器，常用于放置多个 MetricCard",
      },

      Tabs: {
        props: z.object({
          tabs: z.array(
            z.object({
              id: z.string().describe("页签唯一 ID"),
              label: z.string().describe("页签名称"),
              badge: z.string().optional().describe("可选计数或状态角标"),
            }),
          ).describe("页签列表"),
          defaultTab: z.string().optional().describe("默认激活页签 ID"),
        }),
        slots: ["default"],
        description: "多视角页签容器，子元素使用 TabPanel 并通过 tabId 对应",
      },

      TabPanel: {
        props: z.object({
          tabId: z.string().describe("关联的 Tabs.tabs[].id"),
        }),
        slots: ["default"],
        description: "Tabs 内的单个页签面板",
      },

      Divider: {
        props: z.object({
          orientation: z.enum(["horizontal", "vertical"]).optional().describe("分隔线方向"),
        }),
        description: "分隔线",
      },

      // ── 企业数据展示 ───────────────────────────────────────────
      Metric: {
        props: z.object({
          label: z.string().describe("指标标签"),
          valuePath: z.string().optional().describe("数据绑定路径"),
          value: z.union([z.string(), z.number()]).optional().describe("静态值"),
          format: z.enum(["number", "currency", "percent"]).optional().describe("格式化类型"),
        }),
        description: "指标展示，用于显示单个数值数据",
      },

      MetricCard: {
        props: z.object({
          label: z.string().describe("指标名称"),
          value: z.union([z.string(), z.number()]).optional().describe("指标数值"),
          valuePath: z.string().optional().describe("状态数据绑定路径"),
          format: z.enum(["number", "currency", "percent"]).optional().describe("数值格式"),
          delta: z.string().optional().describe("同比/环比变化文本，如 +12.4%"),
          trend: z.enum(["up", "down", "flat"]).optional().describe("趋势方向"),
          hint: z.string().optional().describe("底部补充说明"),
        }),
        description: "带趋势环比的企业级 KPI 指标卡",
      },

      KeyValueGrid: {
        props: z.object({
          title: z.string().optional().describe("区块小标题"),
          items: z.array(
            z.object({
              label: z.string().describe("字段名"),
              value: z.union([z.string(), z.number()]).describe("字段值"),
              mono: z.boolean().optional().describe("是否等宽字体显示（编号/日期/金额）"),
              badge: z.string().optional().describe("可选状态标签"),
            }),
          ).describe("双列键值对列表"),
        }),
        description: "双列键值对备忘网格，适合客户档案、单据详情、关键参数汇总",
      },

      DataTable: {
        props: z.object({
          title: z.string().optional().describe("表格标题"),
          columns: z.array(
            z.object({
              key: z.string().describe("行字段键名"),
              label: z.string().describe("列标题"),
              align: z.enum(["left", "right", "center"]).optional().describe("对齐方式"),
              format: z.enum(["text", "number", "currency", "percent", "badge"]).optional().describe("列格式"),
            }),
          ).describe("列定义"),
          rows: z.array(z.record(z.string(), z.unknown())).describe("数据行"),
          searchable: z.boolean().optional().describe("是否开启前端搜索过滤"),
          sortable: z.boolean().optional().describe("是否开启点击表头排序"),
          exportable: z.boolean().optional().describe("是否支持一键导出 CSV"),
          pageSize: z.number().int().positive().optional().describe("每页条数，默认 8"),
        }),
        description: "企业级可搜索、可排序、可分页与导出 CSV 的数据表格",
      },

      Chart: {
        props: z.object({
          type: z.enum(["bar", "line", "pie", "area"]).describe("图表类型"),
          title: z.string().optional().describe("图表标题"),
          data: z.array(
            z.object({
              label: z.string().describe("维度标签"),
              value: z.number().describe("指标数值"),
              color: z.string().optional().describe("可选自定义颜色"),
            }),
          ).describe("图表数据点"),
          valueFormat: z.enum(["number", "currency", "percent"]).optional().describe("数值格式"),
          height: z.number().optional().describe("图表高度（px）"),
        }),
        description: "响应式矢量图表（柱状图 / 折线图 / 饼图 / 面积图）",
      },

      Callout: {
        props: z.object({
          title: z.string().optional().describe("提示标题"),
          content: z.string().describe("提示正文"),
          tone: z.enum(["info", "success", "warning", "danger"]).optional().describe("语气等级"),
        }),
        description: "结论高亮 / 风险提醒 / 异常告警提示条",
      },

      // ── 文本与徽章 ──────────────────────────────────────────────
      Text: {
        props: z.object({
          content: z.string().describe("文本内容"),
          variant: z.enum(["default", "muted", "heading", "label"]).optional().describe("文本样式"),
        }),
        description: "文本显示",
      },

      Badge: {
        props: z.object({
          label: z.string().describe("徽章文本"),
          variant: z.enum(["default", "secondary", "destructive", "outline"]).optional().describe("徽章样式"),
        }),
        description: "徽章，用于显示状态或标签",
      },

      // ── 交互表单与动作 ─────────────────────────────────────────
      Form: {
        props: z.object({
          id: z.string().describe("表单ID，用于提交"),
        }),
        slots: ["default"],
        description: "表单容器，包含表单字段",
      },

      FormField: {
        props: z.object({
          label: z.string().describe("字段标签"),
          name: z.string().describe("字段名称，用于数据绑定"),
          required: z.boolean().optional().describe("是否必填"),
        }),
        slots: ["default"],
        description: "表单字段容器，包含标签和输入控件",
      },

      Input: {
        props: z.object({
          placeholder: z.string().optional().describe("占位符文本"),
          type: z.enum(["text", "email", "password", "number", "tel", "url"]).optional().describe("输入类型"),
          value: z.string().optional().describe("绑定值（配合 $bindState）"),
          valuePath: z.string().optional().describe("旧版数据绑定路径"),
          disabled: z.boolean().optional().describe("是否禁用"),
        }),
        description: "文本输入框",
      },

      Textarea: {
        props: z.object({
          placeholder: z.string().optional().describe("占位符文本"),
          value: z.string().optional().describe("绑定值（配合 $bindState）"),
          valuePath: z.string().optional().describe("旧版数据绑定路径"),
          rows: z.number().optional().describe("显示行数"),
          disabled: z.boolean().optional().describe("是否禁用"),
        }),
        description: "多行文本输入框",
      },

      Select: {
        props: z.object({
          placeholder: z.string().optional().describe("占位符文本"),
          value: z.string().optional().describe("绑定值（配合 $bindState）"),
          valuePath: z.string().optional().describe("旧版数据绑定路径"),
          options: z.array(
            z.object({
              value: z.string(),
              label: z.string(),
            }),
          ).describe("选项列表"),
          disabled: z.boolean().optional().describe("是否禁用"),
        }),
        description: "下拉选择框",
      },

      Button: {
        props: z.object({
          label: z.string().describe("按钮文本"),
          variant: z.enum(["default", "destructive", "outline", "secondary", "ghost", "link"]).optional().describe("按钮样式"),
          size: z.enum(["default", "sm", "lg", "icon"]).optional().describe("按钮大小"),
          disabled: z.boolean().optional().describe("是否禁用"),
          actionName: z.string().optional().describe("快捷回传给当前会话 Agent 的动作名"),
          payload: z.record(z.string(), z.unknown()).optional().describe("随动作携带的结构化参数"),
        }),
        description: "按钮，支持通过 on.press 动作链或 actionName 触发操作",
      },

      ActionBar: {
        props: z.object({
          align: z.enum(["start", "end", "between"]).optional().describe("对齐方式"),
          actions: z.array(
            z.object({
              id: z.string().describe("动作 ID"),
              label: z.string().describe("按钮文案"),
              variant: z.enum(["default", "destructive", "outline", "secondary", "ghost"]).optional(),
              actionName: z.string().optional().describe("回传给 Agent 的动作名，默认同 label"),
              payload: z.record(z.string(), z.unknown()).optional().describe("动作附带参数"),
              patchState: z.record(z.string(), z.unknown()).optional().describe("触发后原地更新卡片的 state 字段"),
              confirmTitle: z.string().optional().describe("设置后点击会弹出二次确认（高危写操作）"),
              confirmDescription: z.string().optional().describe("二次确认说明"),
            }),
          ).describe("操作按钮组"),
        }),
        description: "业务动作栏，支持一键回流 Agent、原地状态更新与高危动作二次确认",
      },

      // ── 自建应用原生入口卡（#2816：聊天流零 iframe） ──────────
      AppEntryCard: {
        props: z.object({
          appSlug: z.string().describe("本团队已部署自建应用的 slug"),
          viewId: z.string().describe("teamclu.app.json 中声明的 view id"),
          title: z.string().describe("入口卡片标题"),
          summary: z.string().describe("核心内容摘要（用于聊天流展示、搜索与 IM 降级）"),
          params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("路由参数，如 { customerId: 'C-1024' }"),
          badge: z.string().optional().describe("状态标签"),
          metrics: z.array(
            z.object({
              label: z.string(),
              value: z.union([z.string(), z.number()]),
            }),
          ).optional().describe("最多 3 个关键指标摘要"),
          primaryActionLabel: z.string().optional().describe("打开右侧分栏的按钮文案，默认「在右侧打开」"),
        }),
        description: "聊天流零 iframe 的自建应用原生入口卡，点击后在右侧单实例分栏免登打开对应业务页面",
      },
    },

    actions: {
      submit: {
        params: z.object({
          formId: z.string().describe("要提交的表单ID"),
          actionName: z.string().optional().describe("可选动作名称"),
        }),
        description: "提交表单数据并回传当前会话 Agent",
      },
      sendToChat: {
        params: z.object({
          action: z.string().describe("要回传给 Agent 的动作标识"),
          payload: z.record(z.string(), z.unknown()).optional().describe("结构化业务参数"),
        }),
        description: "将用户点击/选择以结构化消息回传当前对话 Agent 继续推进",
      },
      patchState: {
        params: z.object({
          updates: z.record(z.string(), z.unknown()).describe("要原地合并到当前卡片 state 的字段"),
        }),
        description: "原地更新当前卡片状态（Interactable Component，不重复发新卡片）",
      },
      openAppPanel: {
        params: z.object({
          appSlug: z.string().describe("自建应用 slug"),
          viewId: z.string().describe("应用视图 ID"),
          title: z.string().optional().describe("侧栏标题"),
          params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("视图参数"),
        }),
        description: "在右侧单实例分栏打开指定自建应用视图",
      },
      navigate: {
        params: z.object({
          path: z.string().describe("导航路径"),
        }),
        description: "页面导航",
      },
      setData: {
        params: z.object({
          path: z.string().describe("数据路径"),
          value: z.unknown().describe("要设置的值"),
        }),
        description: "设置数据模型中的值",
      },
    },
  })
}

type UiCatalog = ReturnType<typeof buildCatalog>

let uiCatalog: UiCatalog | null = null
let catalogPrompt: string | null = null

/**
 * 组件目录（首次调用时构建）。
 *
 * Building the catalog walks every zod schema above and is only needed to
 * compose a generation prompt, so it happens on first use rather than at
 * import time — the chat renderer imports this package's parsers without
 * ever asking for the catalog.
 */
export function getUiCatalog(): UiCatalog {
  uiCatalog ??= buildCatalog()
  return uiCatalog
}

/**
 * 生成用于 AI 的组件目录提示词（首次调用时生成并缓存）
 */
export function getCatalogPrompt(): string {
  catalogPrompt ??= getUiCatalog().prompt()
  return catalogPrompt
}

/**
 * 组件类型
 */
export type CatalogComponentTypes = keyof UiCatalog["data"]["components"]
