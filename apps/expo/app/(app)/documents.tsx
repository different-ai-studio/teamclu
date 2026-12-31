import { Ionicons } from "@expo/vector-icons";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { useOnboarding } from "../_layout";
import {
  SegmentedFilter,
  type SegmentedFilterSegment,
} from "../../src/features/actors/components/SegmentedFilter";
import {
  buildDocumentTree,
  createTeamDocumentsApi,
  documentEntries,
  documentFileKind,
  findDocumentFolder,
  formatFileSize,
  type DocumentEntry,
  type DocumentFileKind,
  type TeamDocumentListing,
  type TeamDocumentRoot,
} from "../../src/features/documents/team-documents-api";
import { cloudAuth } from "../../src/lib/auth/cloud-auth";
import { cloudAccessToken } from "../../src/lib/cloud-api/client";
import { formatRelativeAbbreviated } from "../../src/lib/relative-time";
import { Hairline } from "../../src/ui/atoms/Hairline";
import { GlassHeader, GLASS_HEADER_HEIGHT } from "../../src/ui/GlassHeader";
import { HeaderBackButton } from "../../src/ui/HeaderBackButton";
import { colors, hai, radii, spacing, typography } from "../../src/ui/theme";

type IconName = React.ComponentProps<typeof Ionicons>["name"];

/**
 * Last listing per team and root, for this launch. Drilling into a folder
 * pushes this same route again; the pushed copy paints from here at once and
 * refreshes behind it instead of showing a spinner per level.
 */
const listingCache = new Map<string, TeamDocumentListing>();

function cacheKey(teamId: string, root: TeamDocumentRoot): string {
  return `${teamId}:${root}`;
}

function parseRoot(value: unknown): TeamDocumentRoot {
  return value === "knowledge" ? "knowledge" : "documents";
}

const ICON_BY_KIND: Record<DocumentFileKind, IconName> = {
  markdown: "document-text-outline",
  text: "document-text-outline",
  pdf: "reader-outline",
  image: "image-outline",
  spreadsheet: "grid-outline",
  presentation: "easel-outline",
  word: "document-outline",
  code: "code-slash-outline",
  audio: "musical-notes-outline",
  video: "videocam-outline",
  archive: "archive-outline",
  other: "document-outline",
};

export type DocumentsPaneProps = {
  embedded?: boolean;
  initialRoot?: TeamDocumentRoot;
  initialFolder?: string;
  leftButton?: ReactNode;
  onSelectDocument?: (doc: { path: string; name: string }) => void;
};

/**
 * 文档: read-only browse of the team's synced 资料库 (`documents/`) and 知识库
 * (`knowledge/`). One route per folder level — `folder` is the path below the
 * root — so the system back gesture walks up the tree.
 */
export default function DocumentsRoute() {
  const params = useLocalSearchParams<{ root?: string; folder?: string }>();
  const folder = typeof params.folder === "string" ? params.folder : "";
  return <DocumentsPane initialFolder={folder} initialRoot={parseRoot(params.root)} />;
}

export function DocumentsPane({
  embedded = false,
  initialRoot = "documents",
  initialFolder = "",
  leftButton,
  onSelectDocument,
}: DocumentsPaneProps) {
  const router = useRouter();
  const { t } = useTranslation();
  const { state } = useOnboarding();
  const teamId = state.currentTeam?.id ?? "";
  const [embeddedFolder, setEmbeddedFolder] = useState(initialFolder);
  const folder = embedded ? embeddedFolder : initialFolder;
  const isTop = folder === "";
  // Only the top level switches roots; a folder belongs to the root it was opened from.
  const [root, setRoot] = useState<TeamDocumentRoot>(initialRoot);

  const [listing, setListing] = useState<TeamDocumentListing | null>(
    () => listingCache.get(cacheKey(teamId, root)) ?? null,
  );
  const [isLoading, setIsLoading] = useState(listing === null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (isCancelled: () => boolean) => {
      if (!teamId) {
        setError(t("Not signed in to a team."));
        return;
      }
      try {
        const api = createTeamDocumentsApi({ getAccessToken: cloudAccessToken(cloudAuth) });
        const next = await api.listDocuments(teamId, root);
        listingCache.set(cacheKey(teamId, root), next);
        if (!isCancelled()) {
          setListing(next);
          setError(null);
        }
      } catch (err) {
        if (!isCancelled()) {
          setError(err instanceof Error ? err.message : t("Couldn't load documents."));
        }
      }
    },
    [root, t, teamId],
  );

  useEffect(() => {
    let cancelled = false;
    const cached = listingCache.get(cacheKey(teamId, root)) ?? null;
    setListing(cached);
    setIsLoading(cached === null);
    setError(null);
    void load(() => cancelled).finally(() => {
      if (!cancelled) setIsLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [load, root, teamId]);

  const refresh = () => {
    setIsRefreshing(true);
    void load(() => false).finally(() => setIsRefreshing(false));
  };

  const tree = useMemo(
    () => (listing ? buildDocumentTree(listing.items, root) : null),
    [listing, root],
  );
  const current = tree ? findDocumentFolder(tree, folder) : null;
  const entries = current ? documentEntries(current) : [];

  const segments: SegmentedFilterSegment<TeamDocumentRoot>[] = [
    {
      tag: "documents",
      title: t("Library"),
      count: root === "documents" && tree ? tree.fileCount : undefined,
    },
    {
      tag: "knowledge",
      title: t("Knowledge base"),
      count: root === "knowledge" && tree ? tree.fileCount : undefined,
    },
  ];

  const openEntry = (entry: DocumentEntry) => {
    if (entry.kind === "folder") {
      if (embedded) {
        setEmbeddedFolder(entry.path);
        return;
      }
      router.push({ pathname: "/(app)/documents", params: { root, folder: entry.path } });
      return;
    }
    if (onSelectDocument) {
      onSelectDocument({ path: entry.path, name: entry.name });
      return;
    }
    router.push({
      pathname: "/(app)/document-preview",
      params: { path: entry.path, name: entry.name },
    });
  };

  const popEmbeddedFolder = () => {
    const slash = folder.lastIndexOf("/");
    setEmbeddedFolder(slash < 0 ? "" : folder.slice(0, slash));
  };

  const title = isTop ? t("Documents") : folder.slice(folder.lastIndexOf("/") + 1);

  return (
    <View style={styles.screen}>
      <GlassHeader>
        <View style={styles.headerSlot}>
          {embedded ? (
            isTop ? (
              leftButton ?? null
            ) : (
              <HeaderBackButton onPress={popEmbeddedFolder} />
            )
          ) : (
            <HeaderBackButton onPress={() => router.back()} />
          )}
        </View>
        <Text numberOfLines={1} style={styles.headerTitle}>
          {title}
        </Text>
        <View style={styles.headerSlot} />
      </GlassHeader>

      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            onRefresh={refresh}
            progressViewOffset={GLASS_HEADER_HEIGHT}
            refreshing={isRefreshing}
            tintColor={colors.slate}
          />
        }
      >
        {isTop ? (
          <SegmentedFilter onSelect={setRoot} segments={segments} selection={root} />
        ) : null}

        {isLoading && !listing ? (
          <View style={styles.stateRow}>
            <ActivityIndicator color={colors.slate} />
          </View>
        ) : error && !listing ? (
          <View style={styles.card}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : entries.length === 0 ? (
          <View style={styles.emptyState}>
            <Ionicons color={colors.basalt} name="folder-open-outline" size={40} />
            <Text style={styles.emptyTitle}>
              {isTop ? t("No files yet") : t("This folder is empty")}
            </Text>
            {isTop ? (
              <Text style={styles.emptyBody}>
                {root === "documents"
                  ? t("Files your team syncs to the library show up here.")
                  : t("Notes your team syncs to the knowledge base show up here.")}
              </Text>
            ) : null}
          </View>
        ) : (
          <View style={styles.card}>
            {entries.map((entry, index) => (
              <View key={`${entry.kind}:${entry.path}`}>
                <DocumentRow entry={entry} onPress={() => openEntry(entry)} />
                {index < entries.length - 1 ? <Hairline style={styles.rowDivider} /> : null}
              </View>
            ))}
          </View>
        )}

        {error && listing ? <Text style={styles.footnote}>{error}</Text> : null}
        {listing?.truncated ? (
          <Text style={styles.footnote}>
            {t("Only the first 5,000 files are listed. Open the desktop app to see the rest.")}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

function DocumentRow({ entry, onPress }: { entry: DocumentEntry; onPress: () => void }) {
  const { t } = useTranslation();
  const isFolder = entry.kind === "folder";
  const icon: IconName = isFolder ? "folder-outline" : ICON_BY_KIND[documentFileKind(entry.name)];
  const time = entry.updatedAt ? formatRelativeAbbreviated(entry.updatedAt) : "";
  const meta = isFolder
    ? [t("{{value}} files", { value: entry.fileCount }), time]
    : [formatFileSize(entry.size), time];

  return (
    <Pressable
      accessibilityLabel={entry.name}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
    >
      <View style={styles.iconTile}>
        <Ionicons color={colors.basalt} name={icon} size={18} />
      </View>
      <View style={styles.rowBody}>
        <Text numberOfLines={1} style={styles.rowTitle}>
          {entry.name}
        </Text>
        <Text numberOfLines={1} style={styles.rowMeta}>
          {meta.filter(Boolean).join(" · ")}
        </Text>
      </View>
      <Ionicons color={colors.slate} name="chevron-forward" size={14} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: radii.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  content: {
    gap: spacing.md,
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
    paddingTop: GLASS_HEADER_HEIGHT + spacing.lg,
  },
  emptyBody: {
    color: colors.basalt,
    paddingHorizontal: 16,
    textAlign: "center",
    ...typography.secondaryBody,
  },
  emptyState: {
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: 24,
    paddingTop: 48,
  },
  emptyTitle: {
    color: colors.onyx,
    ...typography.cardTitle,
    fontSize: 17,
    fontWeight: "600",
  },
  errorText: {
    color: hai.cinnabarDeep,
    padding: spacing.md,
    ...typography.secondaryBody,
  },
  footnote: {
    color: colors.slate,
    paddingHorizontal: spacing.xs,
    ...typography.caption,
  },
  headerSlot: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 40,
    minWidth: 40,
  },
  headerTitle: {
    color: colors.onyx,
    flexShrink: 1,
    paddingHorizontal: spacing.sm,
    ...typography.sectionTitle,
  },
  iconTile: {
    alignItems: "center",
    backgroundColor: hai.pebble,
    borderRadius: radii.button,
    height: 34,
    justifyContent: "center",
    width: 34,
  },
  row: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.md,
    minHeight: 56,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  rowBody: {
    flex: 1,
    gap: 2,
  },
  rowDivider: {
    marginLeft: spacing.md + 34 + spacing.md,
  },
  rowMeta: {
    color: colors.slate,
    ...typography.monoMeta,
  },
  rowPressed: {
    backgroundColor: "rgba(34,32,29,0.04)",
  },
  rowTitle: {
    color: colors.onyx,
    ...typography.body,
  },
  screen: {
    backgroundColor: colors.mist,
    flex: 1,
  },
  stateRow: {
    paddingVertical: spacing.lg,
  },
});
