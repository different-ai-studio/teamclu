import { Ionicons } from "@expo/vector-icons";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import { Hairline } from "../../../ui/atoms/Hairline";
import { colors, radii, spacing, typography } from "../../../ui/theme";
import { parseInviteInput } from "../invite-api";
import { parseJoinLink, type ParsedJoinLink } from "../join-link";

/**
 * Paste a `teamclu://invite?token=…` link (or a bare token). iOS
 * `InviteJoinSheet`.
 *
 *  - `signedOut` (the choice screen): the token is stashed and the user signs
 *    in; the claim runs as that account once signed in.
 *  - `signedIn` (the no-team screen): claims as the current account.
 *
 * A team join link (`https://…/join/<token>` or `teamclu://join?token=…`,
 * #1672) goes to `onJoinLink` instead — never through the named-invite claim.
 */
export function InviteJoinSheet({
  errorMessage,
  isBusy,
  mode,
  onCancel,
  onJoinLink,
  onSubmit,
}: {
  errorMessage: string | null;
  isBusy: boolean;
  mode: "signedOut" | "signedIn";
  onCancel: () => void;
  onSubmit: (token: string) => void | Promise<void>;
  onJoinLink: (link: ParsedJoinLink) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const [raw, setRaw] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const visibleError = localError ?? errorMessage;
  const empty = raw.trim().length === 0;

  const submit = () => {
    if (empty) {
      setLocalError(t("Paste an invite link or token first."));
      return;
    }
    const joinLink = parseJoinLink(raw);
    if (joinLink) {
      setLocalError(null);
      void Promise.resolve(onJoinLink(joinLink)).catch(() => {
        // The caller surfaces the failure through `errorMessage`.
      });
      return;
    }
    const token = parseInviteInput(raw);
    if (!token) {
      setLocalError(t("Couldn't read a token from that link."));
      return;
    }
    setLocalError(null);
    void Promise.resolve(onSubmit(token)).catch(() => {
      // The caller surfaces the failure through `errorMessage`.
    });
  };

  return (
    <View style={styles.sheet}>
      <View style={styles.header}>
        <Text style={styles.title}>{t("Join with invite link")}</Text>
        <Pressable
          accessibilityLabel={t("Cancel")}
          accessibilityRole="button"
          hitSlop={8}
          onPress={onCancel}
          style={styles.closeSlot}
        >
          <Ionicons color={colors.onyx} name="close" size={26} />
        </Pressable>
      </View>
      <Hairline />
      <ScrollView
        contentContainerStyle={styles.body}
        keyboardShouldPersistTaps="handled"
        style={styles.scroll}
      >
        <Text style={styles.caption}>
          {mode === "signedIn"
            ? t("Paste the link your teammate shared to join their team with this account.")
            : t(
                "Paste the link your teammate shared. TeamClu will sign you in and add you to their team.",
              )}
        </Text>
        <TextInput
          autoCapitalize="none"
          autoCorrect={false}
          editable={!isBusy}
          multiline
          numberOfLines={3}
          onChangeText={(value) => {
            setRaw(value);
            if (localError) setLocalError(null);
          }}
          placeholder={t("teamclu://invite?token=… or just the token")}
          placeholderTextColor={colors.slate}
          selectionColor={colors.cinnabar}
          style={styles.input}
          testID="invite.tokenField"
          value={raw}
        />
        {visibleError ? (
          <View style={styles.errorBanner}>
            <Ionicons color={colors.cinnabar} name="warning" size={16} />
            <Text style={styles.errorText}>{visibleError}</Text>
          </View>
        ) : null}
        <Pressable
          accessibilityRole="button"
          disabled={isBusy || empty}
          onPress={submit}
          style={({ pressed }) => [
            styles.submit,
            isBusy || empty ? styles.submitDisabled : null,
            pressed ? styles.pressed : null,
          ]}
          testID="invite.continueButton"
        >
          <Text style={styles.submitLabel}>
            {isBusy ? t("Joining…") : t("Continue")}
          </Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  body: {
    gap: spacing.md,
    padding: spacing.xl,
  },
  caption: {
    color: colors.basalt,
    ...typography.secondaryBody,
  },
  errorBanner: {
    alignItems: "center",
    backgroundColor: "rgba(184,75,54,0.10)",
    borderRadius: radii.card,
    flexDirection: "row",
    gap: 6,
    padding: spacing.sm,
  },
  errorText: {
    color: colors.onyx,
    flex: 1,
    ...typography.caption,
  },
  closeSlot: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 40,
    minWidth: 40,
  },
  header: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    paddingLeft: spacing.lg,
    paddingRight: spacing.md,
    paddingVertical: spacing.xs,
  },
  input: {
    backgroundColor: colors.pebble,
    borderRadius: radii.card,
    color: colors.onyx,
    minHeight: 80,
    padding: spacing.md,
    textAlignVertical: "top",
    ...typography.body,
  },
  pressed: {
    opacity: 0.85,
  },
  scroll: {
    flex: 1,
  },
  sheet: {
    backgroundColor: colors.mist,
    flex: 1,
  },
  submit: {
    alignItems: "center",
    backgroundColor: colors.cinnabar,
    borderRadius: radii.button,
    paddingVertical: 14,
  },
  submitDisabled: {
    opacity: 0.45,
  },
  submitLabel: {
    color: colors.paper,
    ...typography.cardTitle,
  },
  title: {
    color: colors.onyx,
    ...typography.sectionTitle,
  },
});
