import * as React from "react"
import { useTranslation } from "react-i18next"
import { BookmarkPlus, Check } from "lucide-react"
import type { Spec } from "@json-render/core"
import { JSONUIProvider, Renderer } from "@json-render/react"
import { componentRegistry, fallbackComponent } from "@/lib/dynamic-ui/registry"
import type { TemplateInvocation } from "@/lib/dynamic-ui/streaming"
import {
  dispatchDynamicUIActionToSession,
  formatDynamicUIActionMessage,
} from "@/lib/dynamic-ui/action-bridge"
import { useDynamicUICardStateStore } from "@/lib/dynamic-ui/card-state-store"
import {
  instantiateUiTemplate,
  useUiTemplatesStore,
} from "@/stores/ui-templates-store"
import { useCurrentTeamStore } from "@/stores/current-team"
import { useUIStore } from "@/stores/ui"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

interface DynamicUIProps {
  /** UI 树结构（`@json-render/core` 0.24 的 Spec） */
  tree: Spec | null
  /** 是否正在加载/流式传输 */
  loading?: boolean
  /** 初始数据模型 */
  initialData?: Record<string, unknown>
  /** 数据变化回调 */
  onDataChange?: (path: string, value: unknown) => void
  /** Action 处理器 */
  actionHandlers?: Record<string, (params: Record<string, unknown>) => Promise<unknown> | unknown>
}

/**
 * 动态 UI 渲染组件
 * 接收 json-render 0.24 格式的 UI 树并渲染为实际的 React 组件
 */
export function DynamicUI({
  tree,
  loading = false,
  initialData = {},
  onDataChange,
  actionHandlers = {},
}: DynamicUIProps) {
  if (!tree) {
    return null
  }

  return (
    <JSONUIProvider
      registry={componentRegistry}
      initialState={initialData}
      handlers={actionHandlers}
      onStateChange={
        onDataChange
          ? (changes) => changes.forEach((c) => onDataChange(c.path, c.value))
          : undefined
      }
    >
      <div className="w-full" data-testid="dynamic-ui-root">
        <Renderer
          spec={tree}
          registry={componentRegistry}
          loading={loading}
          fallback={fallbackComponent}
        />
      </div>
    </JSONUIProvider>
  )
}

interface DynamicUIMessageProps {
  tree: Spec | null
  templateRef?: TemplateInvocation
  cardId?: string
  sessionId?: string | null
  loading?: boolean
  title?: string
  onSendActionMessage?: (text: string) => Promise<void> | void
}

function SaveTemplateDialog({
  open,
  onOpenChange,
  spec,
  teamId,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  spec: Spec
  teamId: string
}) {
  const { t } = useTranslation()
  const saveTemplate = useUiTemplatesStore((s) => s.saveTemplate)
  const [slug, setSlug] = React.useState("")
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [boundSkillOrApi, setBoundSkillOrApi] = React.useState("")
  const [saving, setSaving] = React.useState(false)
  const [savedOk, setSavedOk] = React.useState(false)

  React.useEffect(() => {
    if (!open) return
    setSavedOk(false)
    const rootEl = spec.elements?.[spec.root] as { props?: { title?: string } } | undefined
    const inferredTitle = rootEl?.props?.title || "自定义业务卡片"
    setName((prev) => prev || inferredTitle)
    setSlug((prev) =>
      prev ||
      `team/${inferredTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "custom-card"}`,
    )
  }, [open, spec])

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!slug.trim() || !name.trim()) return
    setSaving(true)
    try {
      await saveTemplate({
        teamId,
        slug: slug.trim(),
        name: name.trim(),
        description: description.trim() || `${name.trim()} 团队声明式组件模板`,
        specTemplate: spec,
        boundSkillOrApi: boundSkillOrApi.trim() || null,
        visibility: "team",
      })
      setSavedOk(true)
      setTimeout(() => onOpenChange(false), 500)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("dynamicUi.saveTemplateTitle", "保存为团队组件模板")}</DialogTitle>
          <DialogDescription>
            {t(
              "dynamicUi.saveTemplateDescription",
              "免发版沉淀为团队共享声明式模板，后续在对话中可直接命中复用。",
            )}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSave} className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">
              {t("dynamicUi.templateSlugLabel", "模板标识（slug）")}
            </label>
            <Input
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder={t("dynamicUi.templateSlugPlaceholder", "例如 crm/customer-detail")}
              className="font-mono text-xs"
              required
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">
              {t("dynamicUi.templateNameLabel", "模板名称")}
            </label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("dynamicUi.templateNamePlaceholder", "例如 客户详情卡片")}
              required
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">
              {t("dynamicUi.templateDescLabel", "适用场景说明")}
            </label>
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t("dynamicUi.templateDescPlaceholder", "查询单个客户档案与近期订单时展示")}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">
              {t("dynamicUi.templateBindingLabel", "绑定查询 Skill / API（可选）")}
            </label>
            <Input
              value={boundSkillOrApi}
              onChange={(e) => setBoundSkillOrApi(e.target.value)}
              placeholder={t("dynamicUi.templateBindingPlaceholder", "例如 crm/query-customer")}
              className="font-mono text-xs"
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t("common.cancel", "取消")}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={saving || !slug.trim() || !name.trim()}
              className="bg-coral text-white hover:bg-coral/90"
            >
              {savedOk ? (
                <>
                  <Check className="mr-1 h-3.5 w-3.5" />
                  {t("dynamicUi.templateSaved", "已保存")}
                </>
              ) : saving ? (
                t("dynamicUi.templateSaving", "保存中...")
              ) : (
                t("dynamicUi.saveTemplateSubmit", "保存模板")
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * 动态 UI 消息（支持 json-render 0.24、团队模板调用 #2815、动作回流 #2814、右侧应用分栏 #2816）
 */
export function DynamicUIMessage({
  tree,
  templateRef,
  cardId,
  sessionId,
  loading = false,
  onSendActionMessage,
}: DynamicUIMessageProps) {
  const { t } = useTranslation()
  const teamId = useCurrentTeamStore((s) => s.team?.id ?? "")
  const templateRecord = useUiTemplatesStore((s) =>
    templateRef?.template ? s.bySlug[templateRef.template] ?? null : null,
  )
  const loadTemplatesForTeam = useUiTemplatesStore((s) => s.loadForTeam)

  React.useEffect(() => {
    if (templateRef?.template && teamId && !templateRecord) {
      void loadTemplatesForTeam(teamId)
    }
  }, [templateRef?.template, teamId, templateRecord, loadTemplatesForTeam])

  const resolvedSpec = React.useMemo<Spec | null>(() => {
    if (tree) return tree
    if (templateRef && templateRecord) {
      return instantiateUiTemplate(templateRecord, templateRef.state)
    }
    return null
  }, [tree, templateRef, templateRecord])

  const persistedCardState = useDynamicUICardStateStore((s) =>
    cardId ? s.byCardId[cardId] : undefined,
  )
  const patchCardState = useDynamicUICardStateStore((s) => s.patchCardState)
  const setCardPath = useDynamicUICardStateStore((s) => s.setPath)

  const [localFormData, setLocalFormData] = React.useState<Record<string, unknown>>({})
  const [saveDialogOpen, setSaveDialogOpen] = React.useState(false)

  const mergedInitialState = React.useMemo<Record<string, unknown>>(
    () => ({
      ...((resolvedSpec?.state as Record<string, unknown> | undefined) ?? {}),
      ...(templateRef?.state ?? {}),
      ...localFormData,
      ...(persistedCardState ?? {}),
    }),
    [resolvedSpec?.state, templateRef?.state, localFormData, persistedCardState],
  )

  const latestStateRef = React.useRef(mergedInitialState)
  latestStateRef.current = mergedInitialState

  const handleDataChange = React.useCallback(
    (path: string, value: unknown) => {
      const cleanPath = path.startsWith("/") ? path.slice(1) : path
      setLocalFormData((prev) => ({ ...prev, [cleanPath]: value }))
      if (cardId) {
        setCardPath(cardId, cleanPath, value)
      }
    },
    [cardId, setCardPath],
  )

  const sendAction = React.useCallback(
    async (actionName: string, payload: Record<string, unknown>) => {
      const text = formatDynamicUIActionMessage({
        source: "dynamic_ui",
        action: actionName,
        cardId,
        payload,
      })
      if (onSendActionMessage) {
        await onSendActionMessage(text)
        return { success: true, dispatched: true }
      }
      const dispatched = await dispatchDynamicUIActionToSession(sessionId, text)
      return { success: true, dispatched }
    },
    [cardId, onSendActionMessage, sessionId],
  )

  const actionHandlers = React.useMemo(
    () => ({
      submit: async (params: Record<string, unknown>) => {
        const formId = typeof params.formId === "string" ? params.formId : "form"
        const actionName =
          typeof params.actionName === "string" && params.actionName
            ? params.actionName
            : `submit:${formId}`
        return sendAction(actionName, {
          formId,
          values: latestStateRef.current,
        })
      },
      sendToChat: async (params: Record<string, unknown>) => {
        const actionName = typeof params.action === "string" ? params.action : "action"
        const payload =
          params.payload && typeof params.payload === "object"
            ? (params.payload as Record<string, unknown>)
            : {}
        return sendAction(actionName, {
          ...payload,
          state: latestStateRef.current,
        })
      },
      patchState: async (params: Record<string, unknown>) => {
        const updates =
          params.updates && typeof params.updates === "object"
            ? (params.updates as Record<string, unknown>)
            : {}
        setLocalFormData((prev) => ({ ...prev, ...updates }))
        if (cardId) {
          patchCardState(cardId, updates)
        }
        return { success: true, updates }
      },
      openAppPanel: async (params: Record<string, unknown>) => {
        const appSlug = typeof params.appSlug === "string" ? params.appSlug : ""
        const viewId = typeof params.viewId === "string" ? params.viewId : ""
        if (!appSlug || !viewId) return { success: false }
        useUIStore.getState().openAppSidePanel({
          appSlug,
          viewId,
          title: typeof params.title === "string" ? params.title : `${appSlug}/${viewId}`,
          params:
            params.params && typeof params.params === "object"
              ? (params.params as Record<string, string | number | boolean>)
              : undefined,
          sessionId,
          cardId,
        })
        return { success: true }
      },
      setData: async (params: Record<string, unknown>) => {
        const { path, value } = params as { path: string; value: unknown }
        handleDataChange(path, value)
        return { success: true }
      },
      navigate: async (params: Record<string, unknown>) => {
        const path = typeof params.path === "string" ? params.path : ""
        if (path) {
          await sendAction("navigate", { path })
        }
        return { success: true }
      },
    }),
    [cardId, handleDataChange, patchCardState, sendAction, sessionId],
  )

  // Template referenced but not yet registered in this team: graceful summary fallback
  if (!resolvedSpec && templateRef) {
    return (
      <div
        className="rounded-[12px] border border-border bg-paper p-3 text-[12.5px]"
        data-testid="dynamic-ui-template-fallback"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-[11px] text-muted-foreground">
            {templateRef.template}
          </span>
        </div>
        <p className="mt-1 text-ink-2">
          {templateRef.summary || JSON.stringify(templateRef.state ?? {})}
        </p>
      </div>
    )
  }

  if (!resolvedSpec) {
    if (loading) {
      return (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          <span>{t("dynamicUi.generating", "Generating interface...")}</span>
        </div>
      )
    }
    return null
  }

  // Re-key provider when in-place card state patches arrive externally
  const stateRevision = persistedCardState ? JSON.stringify(persistedCardState) : ""

  return (
    <div className="group/dynui relative w-full" data-card-id={cardId}>
      <DynamicUI
        key={`${cardId ?? "card"}:${stateRevision}`}
        tree={resolvedSpec}
        loading={loading}
        initialData={mergedInitialState}
        onDataChange={handleDataChange}
        actionHandlers={actionHandlers}
      />
      {!loading && teamId && !templateRef ? (
        <div className="mt-1 flex justify-end opacity-0 transition-opacity group-hover/dynui:opacity-100 focus-within:opacity-100">
          <button
            type="button"
            onClick={() => setSaveDialogOpen(true)}
            data-testid="dynamic-ui-save-template-btn"
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-panel hover:text-foreground"
          >
            <BookmarkPlus className="h-3 w-3" />
            <span>{t("dynamicUi.saveAsTeamWidget", "保存为团队组件")}</span>
          </button>
        </div>
      ) : null}
      {saveDialogOpen && teamId ? (
        <SaveTemplateDialog
          open={saveDialogOpen}
          onOpenChange={setSaveDialogOpen}
          spec={resolvedSpec}
          teamId={teamId}
        />
      ) : null}
    </div>
  )
}
