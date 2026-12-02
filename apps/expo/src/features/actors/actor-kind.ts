import type { ComponentProps } from "react";
import type { Ionicons } from "@expo/vector-icons";

import { colors } from "../../ui/theme";
import type { TranslateWithOptions } from "../../lib/i18n";
import type { Actor } from "./actor-types";

/**
 * The two kinds of actor as the UI names them: a member (员工) or an agent
 * (智能体). One place, so the list filter, its sections, the picker and the
 * detail page say the same thing (they used to say Human / Humans / Agent
 * Actors / MEMBERS, each translated on its own).
 */
export function actorKindLabel(
  kind: "member" | "agent",
  t: TranslateWithOptions,
): string {
  return kind === "member" ? t("kind.member") : t("kind.agent");
}

export function actorKindLabelFor(
  actor: Pick<Actor, "actorType">,
  t: TranslateWithOptions,
): string {
  if (actor.actorType === "member") return actorKindLabel("member", t);
  if (actor.actorType === "agent") return actorKindLabel("agent", t);
  return t("External");
}

export type ActorStatusIcon = {
  name: ComponentProps<typeof Ionicons>["name"];
  color: string;
  /** Read out by screen readers in place of the icon. */
  label: string;
};

/**
 * An actor's account status (`members.status` / `agents.status`:
 * invited / active / disabled / archived) as an icon. Null for no status.
 * An unknown value keeps its raw text as the label.
 */
export function actorStatusIcon(
  status: string | null | undefined,
  t: TranslateWithOptions,
): ActorStatusIcon | null {
  const value = status?.trim().toLowerCase();
  if (!value) return null;
  switch (value) {
    case "active":
      return {
        name: "checkmark-circle",
        color: colors.sage,
        label: t("status.active"),
      };
    case "invited":
      return {
        name: "mail-outline",
        color: colors.basalt,
        label: t("status.invited"),
      };
    case "disabled":
      return {
        name: "ban-outline",
        color: colors.slate,
        label: t("status.disabled"),
      };
    case "archived":
      return {
        name: "archive-outline",
        color: colors.slate,
        label: t("status.archived"),
      };
    default:
      return {
        name: "help-circle-outline",
        color: colors.slate,
        label: status ?? value,
      };
  }
}
