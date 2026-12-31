import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Markdown from "react-native-markdown-display";

import { buildMarkdownStyles } from "../../sessions/components/markdown-styles";
import { Hairline } from "../../../ui/atoms/Hairline";
import { GlassHeader, GLASS_HEADER_HEIGHT } from "../../../ui/GlassHeader";
import { HeaderBackButton } from "../../../ui/HeaderBackButton";
import { colors, hai, radii, spacing, typography } from "../../../ui/theme";
import { SkillPackageError, skillMarkdownBody } from "../skill-package";
import type {
  TeamEnvSecret,
  TeamMcpServer,
  TeamResourcesApi,
  TeamSkill,
  TeamSkillDetail,
  TeamSkillVersion,
} from "../team-resources-api";

/**
 * One row of the drawer's 技能 / MCP / 密钥保险箱 catalogs. Read-only like the
 * lists; installing and editing happen on a desktop. Ported from iOS
 * `TeamSkillDetailView` / `TeamMcpServerDetailView` / `TeamEnvKeyDetailView`.
 */
export type TeamResourceDetailItem =
  | { kind: "skills"; skill: TeamSkill }
  | { kind: "mcp"; server: TeamMcpServer }
  | { kind: "env"; key: TeamEnvSecret };

export type TeamResourceDetailScreenProps = {
  item: TeamResourceDetailItem;
  teamId: string;
  actorId: string | null;
  api: TeamResourcesApi;
  /** Display names for actor ids (owner, version authors). */
  actorName?: (actorId: string) => string | null;
  onClose?: () => void;
};

const skillMarkdownStyles = buildMarkdownStyles({
  base: { fontFamily: typography.sans.fontFamily, fontSize: 15, lineHeight: 23 },
  text: colors.onyx,
  surface: hai.pebble,
  rule: colors.hairlineStrong,
  link: hai.cinnabar,
  hairline: StyleSheet.hairlineWidth,
});

function formatDate(value: string | null, withTime = false): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return withTime ? date.toLocaleString() : date.toLocaleDateString();
}

export function TeamResourceDetailScreen(props: TeamResourceDetailScreenProps) {
  const { item, onClose } = props;
  const title =
    item.kind === "skills" ? item.skill.slug : item.kind === "mcp" ? item.server.name : item.key.keyId;
  return (
    <View style={styles.screen}>
      <GlassHeader>
        <View style={styles.headerSlot}>
          {onClose ? <HeaderBackButton onPress={onClose} /> : null}
        </View>
        <Text numberOfLines={1} style={styles.headerTitle}>
          {title}
        </Text>
        <View style={styles.headerSlot} />
      </GlassHeader>
      <ScrollView contentContainerStyle={styles.content}>
        {item.kind === "skills" ? <SkillDetail {...props} skill={item.skill} /> : null}
        {item.kind === "mcp" ? <McpDetail server={item.server} /> : null}
        {item.kind === "env" ? <EnvDetail secret={item.key} /> : null}
      </ScrollView>
    </View>
  );
}

// MARK: - Skill

type MarkdownState =
  | { kind: "loading" }
  | { kind: "loaded"; text: string }
  | { kind: "missing" }
  | { kind: "failed"; message: string };

function SkillDetail({
  skill,
  teamId,
  actorId,
  api,
  actorName,
}: TeamResourceDetailScreenProps & { skill: TeamSkill }) {
  const { t } = useTranslation();
  const [detail, setDetail] = useState<TeamSkillDetail | null>(null);
  const [detailFailed, setDetailFailed] = useState(false);
  const defaultVersion = skill.installedVersion ?? skill.latestVersion;
  const [shownVersion, setShownVersion] = useState(defaultVersion);
  const [markdown, setMarkdown] = useState<MarkdownState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    api
      .skillDetail(teamId, skill.slug, actorId)
      .then((value) => {
        if (!cancelled) setDetail(value);
      })
      .catch(() => {
        if (!cancelled) setDetailFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [actorId, api, skill.slug, teamId]);

  useEffect(() => {
    let cancelled = false;
    setMarkdown({ kind: "loading" });
    api
      .skillMarkdown(teamId, skill.slug, shownVersion)
      .then((text) => {
        if (cancelled) return;
        const body = text === null ? "" : skillMarkdownBody(text);
        setMarkdown(body ? { kind: "loaded", text: body } : { kind: "missing" });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        let message = t("Couldn't load SKILL.md.");
        if (err instanceof SkillPackageError) {
          if (err.code === "tooLarge") message = t("This skill package is too large to preview on a phone.");
          if (err.code === "hashMismatch") message = t("The downloaded skill package failed verification.");
        }
        setMarkdown({ kind: "failed", message });
      });
    return () => {
      cancelled = true;
    };
  }, [api, shownVersion, skill.slug, t, teamId]);

  const whenNot = detail?.whenNotToUse ?? "";
  const statusLabel =
    skill.status === "draft" ? t("Draft") : skill.status === "deprecated" ? t("Deprecated") : t("Published");
  const installParts: string[] = [];
  if (skill.installed) {
    if (skill.installedVersion !== null) installParts.push(`v${skill.installedVersion}`);
    if (skill.installScope === "global") installParts.push(t("Global"));
    if (skill.installScope === "workspace") installParts.push(t("Workspace"));
    if (skill.hasUpdate) installParts.push(t("Update available"));
  }
  const installLabel = skill.installed
    ? installParts.join(" · ") || t("Installed")
    : t("Not installed");
  const owner = detail?.ownerActorId ? actorName?.(detail.ownerActorId) ?? null : null;

  return (
    <>
      <Header
        subtitle={detail?.displayName ? skill.slug : null}
        summary={skill.summary}
        title={detail?.displayName ?? skill.slug}
      />

      {skill.whenToUse || whenNot ? (
        <Section label={t("Usage")}>
          {skill.whenToUse ? <TextBlock label={t("When to use")} text={skill.whenToUse} /> : null}
          {skill.whenToUse && whenNot ? <Hairline style={styles.divider} /> : null}
          {whenNot ? <TextBlock label={t("When not to use")} text={whenNot} /> : null}
        </Section>
      ) : null}

      <View style={styles.section}>
        <View style={styles.fileLabelRow}>
          <Text style={styles.fileLabel}>SKILL.md</Text>
          <Text style={styles.fileVersion}>v{shownVersion}</Text>
        </View>
        <View style={[styles.card, styles.fileCard]}>
          {markdown.kind === "loading" ? (
            <ActivityIndicator color={colors.slate} style={styles.fileLoading} />
          ) : markdown.kind === "loaded" ? (
            <Markdown style={skillMarkdownStyles}>{markdown.text}</Markdown>
          ) : (
            <Text style={styles.muted}>
              {markdown.kind === "missing"
                ? t("This version's package has no SKILL.md.")
                : markdown.message}
            </Text>
          )}
        </View>
      </View>

      <Section label={t("Info")}>
        <Row label={t("Status")} value={statusLabel} />
        <Hairline style={styles.divider} />
        <Row label={t("Category")} value={skill.category} />
        <Hairline style={styles.divider} />
        <Row label={t("Latest version")} value={`v${skill.latestVersion}`} />
        <Hairline style={styles.divider} />
        <Row label={t("My install")} muted={!skill.installed} value={installLabel} />
        {owner ? (
          <>
            <Hairline style={styles.divider} />
            <Row label={t("Skill owner")} value={owner} />
          </>
        ) : null}
        {detail?.requires.length ? (
          <>
            <Hairline style={styles.divider} />
            <Row label={t("Requires")} value={detail.requires.join("、")} />
          </>
        ) : null}
        {detail?.updatedAt ? (
          <>
            <Hairline style={styles.divider} />
            <Row label={t("Updated")} muted value={formatDate(detail.updatedAt, true)} />
          </>
        ) : null}
      </Section>

      <View style={styles.section}>
        <Text style={styles.sectionLabel}>{t("Versions")}</Text>
        {detail?.versions.length ? (
          <View style={styles.card}>
            {detail.versions.map((version, index) => (
              <View key={version.version}>
                <VersionRow
                  author={version.createdBy ? actorName?.(version.createdBy) ?? null : null}
                  installed={version.version === skill.installedVersion}
                  onPress={() => setShownVersion(version.version)}
                  selected={version.version === shownVersion}
                  version={version}
                />
                {index < detail.versions.length - 1 ? <Hairline style={styles.divider} /> : null}
              </View>
            ))}
          </View>
        ) : (
          <Text style={styles.muted}>
            {detailFailed
              ? t("Couldn't load the version history.")
              : detail
                ? t("No versions published yet.")
                : t("Loading…")}
          </Text>
        )}
      </View>

      <Text style={styles.muted}>{t("Read-only here. Install, update and remove from the desktop app.")}</Text>
    </>
  );
}

function VersionRow({
  version,
  installed,
  selected,
  author,
  onPress,
}: {
  version: TeamSkillVersion;
  installed: boolean;
  selected: boolean;
  author: string | null;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [styles.versionRow, selected || pressed ? styles.selected : null]}
    >
      <View style={styles.versionHeader}>
        <Text style={styles.versionNumber}>v{version.version}</Text>
        {installed ? <Text style={styles.tag}>{t("INSTALLED")}</Text> : null}
        <View style={styles.spacer} />
        <Text style={styles.meta}>{formatDate(version.createdAt)}</Text>
      </View>
      {version.changelog ? <Text style={styles.body}>{version.changelog}</Text> : null}
      {author ? <Text style={styles.meta}>{author}</Text> : null}
    </Pressable>
  );
}

// MARK: - MCP and env

function McpDetail({ server }: { server: TeamMcpServer }) {
  const { t } = useTranslation();
  const target = server.command ?? server.url ?? "";
  return (
    <>
      <Header summary={server.description ?? ""} title={server.name} />
      <Section label={t("Connection")}>
        <Row
          label={t("Transport")}
          value={server.transport === "remote" ? t("Remote (URL)") : t("Local (command)")}
        />
        {target ? (
          <>
            <Hairline style={styles.divider} />
            <TextBlock code label={server.url ? t("URL") : t("Command")} text={target} />
          </>
        ) : null}
      </Section>
      <Section label={t("My install")}>
        <Row
          label={t("Status")}
          muted={!server.installed}
          value={server.installed ? t("Installed") : t("Not installed")}
        />
      </Section>
      <Text style={styles.muted}>
        {t("Install and configure from the desktop app. Secrets appear only as ${KEY} placeholders; the values live in the key vault.")}
      </Text>
    </>
  );
}

function EnvDetail({ secret }: { secret: TeamEnvSecret }) {
  const { t } = useTranslation();
  return (
    <>
      <Header code summary="" title={secret.keyId} />
      <Section label={t("Info")}>
        <Row label={t("Scope")} value={t("Shared with the whole team")} />
        <Hairline style={styles.divider} />
        <Row label={t("Value")} muted value={t("Encrypted")} />
        {secret.updatedAt ? (
          <>
            <Hairline style={styles.divider} />
            <Row label={t("Updated")} muted value={formatDate(secret.updatedAt, true)} />
          </>
        ) : null}
      </Section>
      <Section label={t("How to reference it")}>
        <TextBlock code label={t("In an MCP config")} text={`\${${secret.keyId}}`} />
      </Section>
      <Text style={styles.muted}>{t("Values are set and used from the desktop app.")}</Text>
    </>
  );
}

// MARK: - Pieces

function Header({
  title,
  subtitle = null,
  summary,
  code = false,
}: {
  title: string;
  subtitle?: string | null;
  summary: string;
  code?: boolean;
}) {
  return (
    <View style={styles.header}>
      <Text selectable style={code ? styles.titleCode : styles.title}>
        {title}
      </Text>
      {subtitle ? <Text style={styles.meta}>{subtitle}</Text> : null}
      {summary ? <Text style={styles.summary}>{summary}</Text> : null}
    </View>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionLabel}>{label}</Text>
      <View style={styles.card}>{children}</View>
    </View>
  );
}

function Row({ label, value, muted = false }: { label: string; value: string; muted?: boolean }) {
  return (
    <View style={styles.row}>
      <Text numberOfLines={1} style={styles.rowLabel}>
        {label}
      </Text>
      <Text numberOfLines={2} style={[styles.rowValue, muted ? styles.rowValueMuted : null]}>
        {value}
      </Text>
    </View>
  );
}

function TextBlock({ label, text, code = false }: { label: string; text: string; code?: boolean }) {
  return (
    <View style={styles.textBlock}>
      <Text style={styles.meta}>{label}</Text>
      <Text selectable style={code ? styles.code : styles.body}>
        {text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  body: { color: colors.onyx, ...typography.secondaryBody },
  card: {
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: radii.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  code: { color: colors.onyx, ...typography.monoMeta, fontSize: 12.5 },
  content: {
    gap: spacing.lg,
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
    paddingTop: GLASS_HEADER_HEIGHT + spacing.lg,
  },
  divider: { marginLeft: spacing.md },
  fileCard: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  fileLabel: { color: colors.basalt, ...typography.eyebrow, textTransform: "none" },
  fileLabelRow: { alignItems: "center", flexDirection: "row", gap: 6, paddingHorizontal: spacing.xs },
  fileLoading: { paddingVertical: spacing.lg },
  fileVersion: { color: colors.slate, ...typography.monoMeta },
  header: { gap: 6, paddingHorizontal: spacing.xs },
  headerSlot: { alignItems: "center", justifyContent: "center", minHeight: 40, minWidth: 40 },
  headerTitle: { color: colors.onyx, flexShrink: 1, ...typography.sectionTitle },
  meta: { color: colors.slate, ...typography.caption },
  muted: { color: colors.slate, paddingHorizontal: spacing.xs, ...typography.caption },
  row: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 13,
  },
  rowLabel: { color: colors.onyx, flex: 1, ...typography.body },
  rowValue: { color: colors.basalt, flexShrink: 1, textAlign: "right", ...typography.secondaryBody },
  rowValueMuted: { color: colors.slate },
  screen: { backgroundColor: colors.mist, flex: 1 },
  section: { gap: spacing.sm },
  sectionLabel: { color: colors.basalt, paddingHorizontal: spacing.xs, ...typography.eyebrow },
  selected: { backgroundColor: "rgba(34,32,29,0.05)" },
  spacer: { flex: 1 },
  summary: { color: colors.basalt, ...typography.secondaryBody },
  tag: { color: hai.sage, fontSize: 10, fontWeight: "700" },
  textBlock: { gap: 4, paddingHorizontal: spacing.md, paddingVertical: 10 },
  title: { color: colors.onyx, ...typography.title },
  titleCode: { color: colors.onyx, ...typography.monoMeta, fontSize: 18, fontWeight: "600" },
  versionHeader: { alignItems: "center", flexDirection: "row", gap: 8 },
  versionNumber: { color: colors.onyx, ...typography.body, fontWeight: "600" },
  versionRow: { gap: 4, paddingHorizontal: spacing.md, paddingVertical: 10 },
});

export default TeamResourceDetailScreen;
