import React, { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import * as WebBrowser from "expo-web-browser";
import type { Spec } from "@json-render/core";
import { JSONUIProvider, Renderer, type ComponentRegistry } from "@json-render/react-native";
import { hai, radii, spacing } from "../../../ui/theme";
import type { ExpoTemplateInvocation } from "../dynamic-ui-parse";

function formatVal(val: unknown, fmt?: string): string {
  if (val === null || val === undefined || val === "") return "-";
  const num = Number(val);
  if (fmt === "currency" && Number.isFinite(num)) return `¥${num.toLocaleString("zh-CN")}`;
  if (fmt === "percent" && Number.isFinite(num)) return `${num.toFixed(1)}%`;
  if (fmt === "number" && Number.isFinite(num)) return num.toLocaleString("zh-CN");
  return String(val);
}

const expoRegistry: ComponentRegistry = {
  Card: ({ element, children }: any) => (
    <View style={styles.card}>
      {element.props?.title ? <Text style={styles.cardTitle}>{element.props.title}</Text> : null}
      {element.props?.description ? (
        <Text style={styles.cardDesc}>{element.props.description}</Text>
      ) : null}
      <View style={styles.cardBody}>{children}</View>
    </View>
  ),
  Stack: ({ element, children }: any) => (
    <View style={element.props?.direction === "row" ? styles.row : styles.col}>{children}</View>
  ),
  KpiGrid: ({ children }: any) => <View style={styles.kpiGrid}>{children}</View>,
  Metric: ({ element }: any) => (
    <View style={styles.metricBox}>
      <Text style={styles.mutedLabel}>{element.props?.label}</Text>
      <Text style={styles.metricVal}>{formatVal(element.props?.value, element.props?.format)}</Text>
    </View>
  ),
  MetricCard: ({ element }: any) => (
    <View style={styles.metricCard}>
      <Text style={styles.mutedLabel}>{element.props?.label}</Text>
      <View style={styles.metricRow}>
        <Text style={styles.metricVal}>
          {formatVal(element.props?.value, element.props?.format)}
        </Text>
        {element.props?.delta ? <Text style={styles.delta}>{element.props.delta}</Text> : null}
      </View>
    </View>
  ),
  KeyValueGrid: ({ element }: any) => (
    <View style={styles.kvBox}>
      {(element.props?.items ?? []).map((item: any, idx: number) => (
        <View key={`${item.label}-${idx}`} style={styles.kvRow}>
          <Text style={styles.kvLabel}>{item.label}</Text>
          <Text style={styles.kvVal}>{String(item.value ?? "-")}</Text>
        </View>
      ))}
    </View>
  ),
  Callout: ({ element }: any) => (
    <View style={styles.callout}>
      {element.props?.title ? <Text style={styles.calloutTitle}>{element.props.title}</Text> : null}
      <Text style={styles.calloutBody}>{element.props?.content}</Text>
    </View>
  ),
  DataTable: ({ element }: any) => {
    const cols = Array.isArray(element.props?.columns) ? element.props.columns : [];
    const rows = Array.isArray(element.props?.rows) ? element.props.rows.slice(0, 6) : [];
    return (
      <View style={styles.tableBox}>
        {element.props?.title ? <Text style={styles.tableTitle}>{element.props.title}</Text> : null}
        {rows.map((row: Record<string, unknown>, rIdx: number) => (
          <View key={rIdx} style={styles.tableRow}>
            {cols.map((col: any) => (
              <Text key={col.key} style={styles.tableCell}>
                {col.label}: {formatVal(row?.[col.key], col.format)}
              </Text>
            ))}
          </View>
        ))}
      </View>
    );
  },
  Text: ({ element }: any) => <Text style={styles.bodyText}>{element.props?.content}</Text>,
  Badge: ({ element }: any) => (
    <View style={styles.badge}>
      <Text style={styles.badgeText}>{element.props?.label}</Text>
    </View>
  ),
  Divider: () => <View style={styles.divider} />,
  Tabs: ({ element, children }: any) => {
    const tabs = Array.isArray(element.props?.tabs) ? element.props.tabs : [];
    const [active, setActive] = useState(element.props?.defaultTab || tabs[0]?.id || "");
    return (
      <View style={styles.col}>
        <View style={styles.row}>
          {tabs.map((tab: any) => (
            <Pressable
              key={tab.id}
              onPress={() => setActive(tab.id)}
              style={[styles.tabPill, active === tab.id && styles.tabPillActive]}
            >
              <Text style={styles.tabText}>{tab.label}</Text>
            </Pressable>
          ))}
        </View>
        <View>{children}</View>
      </View>
    );
  },
  TabPanel: ({ children }: any) => <View>{children}</View>,
  AppEntryCard: ({ element }: any) => (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>{element.props?.title}</Text>
      <Text style={styles.bodyText}>{element.props?.summary}</Text>
      <Pressable
        style={styles.appBtn}
        onPress={() => {
          const slug = element.props?.appSlug;
          const viewId = element.props?.viewId;
          if (slug && viewId) {
            void WebBrowser.openBrowserAsync(`https://${slug}.apps.teamclu.cn/views/${viewId}`);
          }
        }}
      >
        <Text style={styles.appBtnText}>
          {element.props?.primaryActionLabel || "在浏览器中打开应用"}
        </Text>
      </Pressable>
    </View>
  ),
};

export function DynamicUICard({
  spec,
  templateRef,
  summary,
}: {
  spec: Spec | null;
  templateRef?: ExpoTemplateInvocation;
  summary?: string;
}) {
  const initialState = useMemo(
    () => ({
      ...((spec?.state as Record<string, unknown> | undefined) ?? {}),
      ...(templateRef?.state ?? {}),
    }),
    [spec?.state, templateRef?.state],
  );

  if (!spec) {
    return (
      <View style={styles.card}>
        {templateRef?.template ? (
          <Text style={styles.mutedLabel}>{templateRef.template}</Text>
        ) : null}
        <Text style={styles.bodyText}>{summary || templateRef?.summary || "[动态卡片]"}</Text>
      </View>
    );
  }

  return (
    <JSONUIProvider registry={expoRegistry} initialState={initialState}>
      <Renderer spec={spec} registry={expoRegistry} />
    </JSONUIProvider>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radii.card,
    borderWidth: 1,
    borderColor: hai.hairline,
    backgroundColor: hai.paper,
    padding: spacing.sm + 2,
    gap: 6,
  },
  cardTitle: { fontSize: 14, fontWeight: "600", color: hai.onyx },
  cardDesc: { fontSize: 12, color: hai.basalt },
  cardBody: { gap: 8 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  col: { gap: 8 },
  kpiGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  metricBox: { gap: 2 },
  metricCard: {
    flexGrow: 1,
    minWidth: 120,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: hai.hairline,
    padding: 8,
    gap: 2,
  },
  metricRow: { flexDirection: "row", alignItems: "baseline", gap: 6 },
  mutedLabel: { fontSize: 11, color: hai.basalt },
  metricVal: { fontSize: 16, fontWeight: "600", color: hai.onyx },
  delta: { fontSize: 11, color: hai.cinnabar },
  kvBox: { gap: 4, borderTopWidth: 1, borderTopColor: hai.hairline, paddingTop: 6 },
  kvRow: { flexDirection: "row", justifyContent: "space-between", gap: 8 },
  kvLabel: { fontSize: 12, color: hai.basalt },
  kvVal: { fontSize: 12, fontWeight: "500", color: hai.onyx },
  callout: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: hai.hairline,
    backgroundColor: hai.mist,
    padding: 8,
    gap: 2,
  },
  calloutTitle: { fontSize: 12, fontWeight: "600", color: hai.onyx },
  calloutBody: { fontSize: 12, color: hai.onyx },
  tableBox: { gap: 4 },
  tableTitle: { fontSize: 12, fontWeight: "600", color: hai.onyx },
  tableRow: {
    borderTopWidth: 1,
    borderTopColor: hai.hairline,
    paddingTop: 4,
    gap: 2,
  },
  tableCell: { fontSize: 12, color: hai.onyx },
  bodyText: { fontSize: 13, color: hai.onyx, lineHeight: 19 },
  badge: {
    alignSelf: "flex-start",
    borderRadius: 4,
    borderWidth: 1,
    borderColor: hai.hairline,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  badgeText: { fontSize: 11, color: hai.basalt },
  divider: { height: 1, backgroundColor: hai.hairline },
  tabPill: {
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    backgroundColor: hai.mist,
  },
  tabPillActive: { borderWidth: 1, borderColor: hai.onyx },
  tabText: { fontSize: 12, color: hai.onyx },
  appBtn: {
    marginTop: 4,
    alignSelf: "flex-start",
    borderRadius: 7,
    backgroundColor: hai.cinnabar,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  appBtnText: { fontSize: 12, fontWeight: "600", color: "#FFFFFF" },
});
