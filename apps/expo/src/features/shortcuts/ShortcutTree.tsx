import { Ionicons } from "@expo/vector-icons";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { Shortcut } from "./shortcut-types";
import { colors, typography } from "../../ui/theme";

/**
 * The shortcuts tree that used to be the left drawer's body: Personal and Team
 * sections, folders expanding in place as iOS `ShortcutMenuRow` does. It now
 * lives on its own screen (`/(app)/shortcuts-browse`), reached from the nav
 * drawer's 更多 group.
 */
export function ShortcutTreeSections({
  onOpen,
  shortcuts,
}: {
  onOpen: (shortcut: Shortcut) => void;
  shortcuts: ReadonlyArray<Shortcut>;
}) {
  const { t } = useTranslation();
  // Folders expand in place. Without this a folder row was visible, tappable
  // and inert — `openShortcutTarget` has no folder branch.
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const childrenByParent = useMemo(() => {
    const map = new Map<string, Shortcut[]>();
    for (const row of shortcuts) {
      if (!row.parentId) continue;
      const bucket = map.get(row.parentId);
      if (bucket) bucket.push(row);
      else map.set(row.parentId, [row]);
    }
    for (const bucket of map.values()) bucket.sort((a, b) => a.order - b.order);
    return map;
  }, [shortcuts]);

  const toggleFolder = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const personalRoots = shortcuts
    .filter((row) => row.scope === "personal" && row.parentId === null)
    .sort((a, b) => a.order - b.order);
  const teamRoots = shortcuts
    .filter((row) => row.scope === "team" && row.parentId === null)
    .sort((a, b) => a.order - b.order);

  return (
    <View style={styles.sections}>
      {personalRoots.length > 0 ? (
        <ShortcutSection
          childrenByParent={childrenByParent}
          count={personalRoots.length}
          expandedIds={expandedIds}
          onOpen={onOpen}
          onToggleFolder={toggleFolder}
          rows={personalRoots}
          title={t("Personal")}
        />
      ) : null}
      {teamRoots.length > 0 ? (
        <ShortcutSection
          childrenByParent={childrenByParent}
          count={teamRoots.length}
          expandedIds={expandedIds}
          onOpen={onOpen}
          onToggleFolder={toggleFolder}
          rows={teamRoots}
          title={t("Team")}
        />
      ) : null}
    </View>
  );
}

/** Whether `ShortcutTreeSections` would draw anything for these rows. */
export function hasRootShortcuts(shortcuts: ReadonlyArray<Shortcut>): boolean {
  return shortcuts.some(
    (row) => row.parentId === null && (row.scope === "personal" || row.scope === "team"),
  );
}

function ShortcutSection({
  childrenByParent,
  count,
  expandedIds,
  onOpen,
  onToggleFolder,
  rows,
  title,
}: {
  childrenByParent: ReadonlyMap<string, Shortcut[]>;
  count: number;
  expandedIds: ReadonlySet<string>;
  onOpen: (shortcut: Shortcut) => void;
  onToggleFolder: (id: string) => void;
  rows: Shortcut[];
  title: string;
}) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionHeader}>
        {title.toUpperCase()} · {count}
      </Text>
      <View>
        {rows.map((row) => (
          <ShortcutTree
            childrenByParent={childrenByParent}
            depth={0}
            expandedIds={expandedIds}
            key={row.id}
            onOpen={onOpen}
            onToggleFolder={onToggleFolder}
            row={row}
          />
        ))}
      </View>
    </View>
  );
}

/** Indent per level, matching iOS `ShortcutRowMetrics.childIndent`. */
const CHILD_INDENT = 22;

export function ShortcutTree({
  childrenByParent,
  depth,
  expandedIds,
  onOpen,
  onToggleFolder,
  row,
}: {
  childrenByParent: ReadonlyMap<string, Shortcut[]>;
  depth: number;
  expandedIds: ReadonlySet<string>;
  onOpen: (shortcut: Shortcut) => void;
  onToggleFolder: (id: string) => void;
  row: Shortcut;
}) {
  const { t } = useTranslation();
  const isFolder = row.nodeType === "folder";
  const isExpanded = expandedIds.has(row.id);
  const children = isFolder ? childrenByParent.get(row.id) ?? [] : [];

  return (
    <View>
      <ShortcutRow
        depth={depth}
        isExpanded={isExpanded}
        onPress={() => (isFolder ? onToggleFolder(row.id) : onOpen(row))}
        row={row}
      />
      {isFolder && isExpanded ? (
        children.length === 0 ? (
          <Text style={[styles.shortcutEmpty, { paddingLeft: (depth + 1) * CHILD_INDENT + 12 }]}>
            {t("Empty")}
          </Text>
        ) : (
          children.map((child) => (
            <ShortcutTree
              childrenByParent={childrenByParent}
              depth={depth + 1}
              expandedIds={expandedIds}
              key={child.id}
              onOpen={onOpen}
              onToggleFolder={onToggleFolder}
              row={child}
            />
          ))
        )
      ) : null}
    </View>
  );
}

function ShortcutRow({
  depth,
  isExpanded,
  onPress,
  row,
}: {
  depth: number;
  isExpanded: boolean;
  onPress: () => void;
  row: Shortcut;
}) {
  const isFolder = row.nodeType === "folder";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={isFolder ? { expanded: isExpanded } : undefined}
      onPress={onPress}
      style={({ pressed }) => [
        styles.shortcutRow,
        { paddingLeft: 12 + depth * CHILD_INDENT },
        pressed ? styles.shortcutRowPressed : null,
      ]}
    >
      {/* Children are plain indented text — no icon, no chevron, as iOS does. */}
      {depth === 0 ? (
        <View style={styles.shortcutIcon}>
          <Ionicons color={colors.basalt} name={iconForNode(row)} size={15} />
        </View>
      ) : null}
      <Text numberOfLines={1} style={styles.shortcutLabel}>
        {row.label}
      </Text>
      <View style={styles.spacer} />
      {depth === 0 ? (
        isFolder ? (
          <Ionicons
            color={colors.slate}
            name={isExpanded ? "chevron-down" : "chevron-forward"}
            size={14}
          />
        ) : (
          <Ionicons color={colors.slate} name="open-outline" size={14} />
        )
      ) : null}
    </Pressable>
  );
}

function iconForNode(row: Shortcut): React.ComponentProps<typeof Ionicons>["name"] {
  switch (row.nodeType) {
    case "folder":
      return "folder-outline";
    case "session":
      return "chatbubbles-outline";
    case "team":
      return "people-outline";
    case "external":
      return "link-outline";
    case "url":
    default:
      return "globe-outline";
  }
}

const styles = StyleSheet.create({
  section: {
    gap: 4,
  },
  sectionHeader: {
    color: colors.slate,
    fontFamily: typography.mono.fontFamily,
    fontSize: 10.5,
    fontWeight: "600",
    letterSpacing: 0.4,
    paddingBottom: 2,
    paddingHorizontal: 20,
    textTransform: "uppercase",
  },
  sections: {
    gap: 16,
  },
  shortcutEmpty: {
    color: colors.slate,
    opacity: 0.7,
    paddingVertical: 8,
    ...typography.caption,
  },
  shortcutIcon: {
    alignItems: "center",
    paddingLeft: 18,
    width: 36,
  },
  shortcutLabel: {
    color: colors.onyx,
    flexShrink: 1,
    paddingLeft: 6,
    ...typography.body,
    fontSize: 15,
  },
  shortcutRow: {
    alignItems: "center",
    flexDirection: "row",
    minHeight: 44,
    paddingRight: 18,
    paddingVertical: 8,
  },
  shortcutRowPressed: {
    backgroundColor: "rgba(34,32,29,0.04)",
  },
  spacer: {
    flex: 1,
  },
});
