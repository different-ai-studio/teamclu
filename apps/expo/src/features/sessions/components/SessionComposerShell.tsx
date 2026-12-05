import { Ionicons } from "@expo/vector-icons";
import type { ComponentProps } from "react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import { colors, hai, radii, shadows, spacing, typography } from "../../../ui/theme";
import {
  agentButtonLabel,
  composerInputMode,
  composerRightButton,
} from "./composer-state";
import { RecordingWaveform } from "./RecordingWaveform";
import {
  buildComposerPresentation,
} from "./session-composer-copy";
import { useVoiceRecorder } from "./voice-recorder";
import { ClipboardImagePasteButton, useClipboardHasImage } from "./ClipboardImagePaste";
import type { UploadedAttachment } from "../attachment-upload";
import type { SessionDetailConnectionState } from "../session-detail-controller";
import { impactLight } from "../../../lib/haptics";

type SessionComposerShellProps = {
  composerText: string;
  connectionState: SessionDetailConnectionState;
  isSending: boolean;
  onAttach?: () => void;
  onChangeText: (value: string) => void;
  onRemovePendingAttachment?: (path: string) => void;
  onSend: () => void;
  pendingAttachments?: readonly UploadedAttachment[];
  sendErrorMessage: string | null;
  /** Display names of the agents currently selected, in chip order. */
  selectedAgentNames?: ReadonlyArray<string>;
  /** Opens the agents sheet — iOS's row-2 `@` button. */
  onOpenAgents?: () => void;
  /** A clipboard image to attach; the paste button shows only when given. */
  onPasteImage?: (data: string) => void;
};


export function SessionComposerShell({
  composerText,
  connectionState,
  isSending,
  onAttach,
  onChangeText,
  onRemovePendingAttachment,
  onSend,
  onOpenAgents,
  onPasteImage,
  pendingAttachments = [],
  selectedAgentNames = [],
  sendErrorMessage,
}: SessionComposerShellProps) {
  const { t } = useTranslation();
  const agentLabel = agentButtonLabel(selectedAgentNames);
  const presentation = buildComposerPresentation({
    agentLabel,
    composerText,
    connectionState,
    isSending,
    pendingAttachmentCount: pendingAttachments.length,
    sendErrorMessage,
  });
  const recorder = useVoiceRecorder();
  const inputRef = useRef<TextInput>(null);
  const [inputFocused, setInputFocused] = useState(false);
  const clipboardHasImage = useClipboardHasImage(Boolean(onPasteImage) && inputFocused);
  const [recordError, setRecordError] = useState<string | null>(null);
  const hasPendingAttachments = pendingAttachments.length > 0;
  const rightButton = composerRightButton({
    hasText: composerText.trim().length > 0 || hasPendingAttachments,
    isRecording: recorder.isRecording,
  });
  const inputMode = composerInputMode(recorder.isRecording);
  const agentCount = selectedAgentNames.length;

  const handleMicToggle = async () => {
    setRecordError(null);
    try {
      impactLight();
      if (recorder.isRecording) {
        const text = await recorder.stop();
        if (text) {
          onChangeText(`${composerText}${composerText.length > 0 ? " " : ""}${text}`);
        }
      } else {
        await recorder.start();
      }
    } catch (err) {
      setRecordError(err instanceof Error ? t(err.message) : t("Couldn't access microphone."));
    }
  };

  return (
    <View style={styles.wrapper}>
      {onPasteImage && clipboardHasImage ? (
        <ClipboardImagePasteButton onPaste={onPasteImage} />
      ) : null}
      {hasPendingAttachments ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.attachmentTray}
          contentContainerStyle={styles.attachmentTrayContent}
        >
          {pendingAttachments.map((attachment) => (
            <PendingAttachmentTile
              attachment={attachment}
              key={attachment.path}
              onRemove={
                onRemovePendingAttachment
                  ? () => onRemovePendingAttachment(attachment.path)
                  : undefined
              }
            />
          ))}
        </ScrollView>
      ) : null}

      {/* The IM bar, as iOS `SessionComposer.composerBar`: [+] · a pill
          holding the field (or the waveform) with @ at its trailing edge ·
          one round button. One line at rest, growing with the text; who the
          message goes to is in the placeholder and on the @. */}
      <View style={styles.bar}>
        <Pressable
          accessibilityLabel={t("Attach")}
          accessibilityRole="button"
          disabled={!onAttach}
          onPress={onAttach}
          style={({ pressed }) => [styles.barButton, styles.barButtonPlain, pressed ? styles.pressed : null]}
        >
          <Ionicons color={onAttach ? colors.onyx : colors.slate} name="add" size={22} />
        </Pressable>

        <Pressable
          accessible={false}
          onPress={() => inputRef.current?.focus()}
          style={styles.pill}
        >
          <View style={styles.pillField}>
            {inputMode === "waveform" ? (
              <RecordingWaveform level={recorder.level} />
            ) : (
              <TextInput
                editable={!isSending && connectionState !== "disconnected"}
                multiline
                onBlur={() => setInputFocused(false)}
                onChangeText={onChangeText}
                onFocus={() => setInputFocused(true)}
                placeholder={presentation.placeholder}
                placeholderTextColor={colors.faint}
                ref={inputRef}
                selectionColor={colors.coral}
                style={styles.input}
                value={composerText}
              />
            )}
          </View>
          <Pressable
            accessibilityLabel={t("Agents, {{count}} selected", { count: agentCount })}
            accessibilityRole="button"
            disabled={!onOpenAgents}
            hitSlop={4}
            onPress={onOpenAgents}
            style={styles.agentButton}
          >
            <Ionicons color={agentCount > 0 ? hai.cinnabar : colors.slate} name="at" size={19} />
            {agentCount > 1 ? (
              <View style={styles.agentBadge}>
                <Text style={styles.agentBadgeText}>{agentCount}</Text>
              </View>
            ) : null}
          </Pressable>
        </Pressable>

        {rightButton === "send" ? (
          <Pressable
            accessibilityLabel={t("Send")}
            accessibilityRole="button"
            accessibilityState={{ disabled: presentation.isDisabled }}
            disabled={presentation.isDisabled}
            onPress={onSend}
            style={({ pressed }) => [
              styles.barButton,
              styles.sendButton,
              presentation.isDisabled ? styles.sendButtonDisabled : null,
              pressed && !presentation.isDisabled ? styles.pressed : null,
            ]}
          >
            <Ionicons color="#FFFFFF" name="arrow-up" size={20} />
          </Pressable>
        ) : (
          <Pressable
            accessibilityLabel={
              rightButton === "stopRecording" ? t("Stop recording") : t("Voice input")
            }
            accessibilityRole="button"
            onPress={handleMicToggle}
            style={({ pressed }) => [
              styles.barButton,
              rightButton === "stopRecording" ? styles.micButtonRecording : styles.barButtonPlain,
              pressed ? styles.pressed : null,
            ]}
          >
            <Ionicons
              color={rightButton === "stopRecording" ? "#FFFFFF" : colors.onyx}
              name={rightButton === "stopRecording" ? "stop" : "mic-outline"}
              size={20}
            />
          </Pressable>
        )}
      </View>

      {recordError ?? (recorder.errorMessage ? t(recorder.errorMessage) : null) ? (
        <Text style={styles.helperTextError}>
          {recordError ?? t(recorder.errorMessage ?? "")}
        </Text>
      ) : presentation.helperText ? (
        <Text style={styles.helperText}>{presentation.helperText}</Text>
      ) : null}
    </View>
  );
}

function PendingAttachmentTile({
  attachment,
  onRemove,
}: {
  attachment: UploadedAttachment;
  onRemove?: () => void;
}) {
  const { t } = useTranslation();
  const mime = attachment.mime ?? "";
  const isImage = mime.startsWith("image/");
  const label = attachment.path.split("/").pop() ?? t("Attachment");
  return (
    <View style={styles.attachmentTile}>
      {isImage && attachment.publicUrl ? (
        <Image
          accessibilityLabel={label}
          resizeMode="cover"
          source={{ uri: attachment.publicUrl }}
          style={styles.attachmentPreviewImage}
        />
      ) : (
        <View style={styles.attachmentFilePreview}>
          <Ionicons color={colors.basalt} name="document-outline" size={18} />
          <Text numberOfLines={1} style={styles.attachmentFileLabel}>
            {label}
          </Text>
        </View>
      )}
      {onRemove ? (
        <Pressable
          accessibilityLabel={t("Remove {{value}}", { value: label })}
          accessibilityRole="button"
          hitSlop={6}
          onPress={onRemove}
          style={styles.attachmentRemoveButton}
        >
          <Ionicons color={colors.paper} name="close" size={12} />
        </Pressable>
      ) : null}
    </View>
  );
}

const BAR_HEIGHT = 40;

const styles = StyleSheet.create({
  agentBadge: {
    alignItems: "center",
    backgroundColor: hai.cinnabar,
    borderRadius: 999,
    justifyContent: "center",
    minHeight: 15,
    minWidth: 15,
    paddingHorizontal: 3,
    position: "absolute",
    right: 3,
    top: 4,
  },
  agentBadgeText: {
    color: "#FFFFFF",
    fontSize: 10,
    fontVariant: ["tabular-nums"],
    fontWeight: "700",
  },
  agentButton: {
    alignItems: "center",
    height: BAR_HEIGHT,
    justifyContent: "center",
    width: BAR_HEIGHT,
  },
  bar: {
    alignItems: "flex-end",
    flexDirection: "row",
    gap: 8,
  },
  barButton: {
    alignItems: "center",
    borderRadius: BAR_HEIGHT / 2,
    height: BAR_HEIGHT,
    justifyContent: "center",
    width: BAR_HEIGHT,
  },
  barButtonPlain: {
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderWidth: StyleSheet.hairlineWidth,
    ...shadows.composer,
  },
  micButtonRecording: {
    backgroundColor: hai.cinnabarDeep,
  },
  pill: {
    alignItems: "flex-end",
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: BAR_HEIGHT / 2,
    borderWidth: StyleSheet.hairlineWidth,
    flex: 1,
    flexDirection: "row",
    minHeight: BAR_HEIGHT,
    ...shadows.composer,
  },
  pillField: {
    flex: 1,
    justifyContent: "center",
    minHeight: BAR_HEIGHT,
    paddingLeft: 14,
    paddingVertical: 9,
  },
  pressed: {
    opacity: 0.8,
  },
  attachmentFileLabel: {
    color: colors.basalt,
    maxWidth: 58,
    textAlign: "center",
    ...typography.caption,
  },
  attachmentFilePreview: {
    alignItems: "center",
    backgroundColor: colors.panel,
    gap: 4,
    height: "100%",
    justifyContent: "center",
    paddingHorizontal: 6,
    width: "100%",
  },
  attachmentPreviewImage: {
    borderRadius: radii.card,
    height: "100%",
    width: "100%",
  },
  attachmentRemoveButton: {
    alignItems: "center",
    backgroundColor: "rgba(34,32,29,0.72)",
    borderColor: colors.paper,
    borderRadius: 999,
    height: 20,
    justifyContent: "center",
    position: "absolute",
    right: 4,
    top: 4,
    width: 20,
  },
  attachmentTile: {
    backgroundColor: colors.paper,
    borderColor: colors.border,
    borderRadius: radii.card,
    borderWidth: 1,
    height: 64,
    overflow: "hidden",
    width: 64,
  },
  attachmentTray: {
    flexGrow: 0,
  },
  attachmentTrayContent: {
    gap: spacing.sm,
    paddingHorizontal: 2,
    paddingTop: 2,
  },

  helperText: {
    color: colors.ink2,
    ...typography.caption,
  },
  input: {
    color: colors.onyx,
    fontSize: 16,
    // Six lines, then the field scrolls.
    maxHeight: 132,
    padding: 0,
  },
  helperTextError: {
    color: hai.cinnabarDeep,
    ...typography.caption,
  },

  // Filled in the brand red, as IM send buttons are.
  sendButton: {
    backgroundColor: hai.cinnabar,
  },
  sendButtonDisabled: {
    opacity: 0.35,
  },
  // Inset from the screen edges like the chip bar above it, so the card reads
  // as a floating bar rather than a slab glued to both sides.
  wrapper: {
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
  },
});

export default SessionComposerShell;
