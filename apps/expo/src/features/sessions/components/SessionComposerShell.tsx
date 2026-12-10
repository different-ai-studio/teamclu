import { Ionicons } from "@expo/vector-icons";
import type { ComponentProps } from "react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Image } from "expo-image";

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
import {
  COMPOSER_BAR_HEIGHT,
  COMPOSER_DISC_INSET,
  ComposerAgentButton,
  type ComposerAgent,
} from "./ComposerAgentButton";
import { PressableScale } from "../../../ui/atoms/PressableScale";
import type { UploadingAttachment } from "../pending-attachments";
import Reanimated, { FadeIn, FadeInDown, FadeOut, LinearTransition, ZoomIn } from "react-native-reanimated";

type SessionComposerShellProps = {
  composerText: string;
  connectionState: SessionDetailConnectionState;
  isSending: boolean;
  onAttach?: () => void;
  onChangeText: (value: string) => void;
  onRemovePendingAttachment?: (path: string) => void;
  onSend: () => void;
  pendingAttachments?: readonly UploadedAttachment[];
  /** Picked files still uploading: spinner tiles, and send waits for them. */
  uploadingAttachments?: readonly UploadingAttachment[];
  sendErrorMessage: string | null;
  /** The agents currently addressed, in chip order. */
  selectedAgents?: ReadonlyArray<ComposerAgent>;
  /** Opens the agents sheet, from the round agent button. */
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
  uploadingAttachments = [],
  selectedAgents = [],
  sendErrorMessage,
}: SessionComposerShellProps) {
  const { t } = useTranslation();
  const selectedAgentNames = selectedAgents.map((agent) => agent.displayName);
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
  const hasPendingAttachments = pendingAttachments.length > 0 || uploadingAttachments.length > 0;
  const isUploadingAttachments = uploadingAttachments.length > 0;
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
        <Reanimated.View entering={FadeIn.duration(160)} exiting={FadeOut.duration(120)}>
          <ClipboardImagePasteButton onPaste={onPasteImage} />
        </Reanimated.View>
      ) : null}
      {hasPendingAttachments ? (
        <Reanimated.View
          entering={FadeInDown.duration(180)}
          exiting={FadeOut.duration(120)}
          layout={LinearTransition.duration(180)}
        >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.attachmentTray}
          contentContainerStyle={styles.attachmentTrayContent}
        >
          {uploadingAttachments.map((upload) => (
            <Reanimated.View
              entering={ZoomIn.duration(160)}
              key={upload.id}
              style={styles.attachmentTile}
              testID="composer.uploadingTile"
            >
              {upload.mime?.startsWith("image/") !== false ? (
                <Image
                  contentFit="cover"
                  source={{ uri: upload.localUri }}
                  style={styles.attachmentPreviewImage}
                />
              ) : null}
              <View style={styles.uploadingOverlay}>
                <ActivityIndicator color={colors.paper} size="small" />
              </View>
            </Reanimated.View>
          ))}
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
        </Reanimated.View>
      ) : null}

      {/* The bar, after 灵光's: one tall pill — [+] · the field (or the
          waveform) · mic, which turns into send once there is something to
          send and into stop while recording · the addressed agent as a disc
          at the pill's right end, which opens the agents sheet. */}
      <View style={styles.bar}>
        <Pressable
          accessible={false}
          onPress={() => inputRef.current?.focus()}
          style={styles.pill}
        >
          <PressableScale
            accessibilityLabel={t("Attach")}
            accessibilityRole="button"
            disabled={!onAttach}
            onPress={
              onAttach
                ? () => {
                    impactLight();
                    onAttach();
                  }
                : undefined
            }
            style={styles.pillButton}
            testID="composer.plusButton"
          >
            <Ionicons color={onAttach ? colors.onyx : colors.slate} name="add" size={26} />
          </PressableScale>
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
                testID="composer.textField"
                value={composerText}
              />
            )}
          </View>
          {rightButton === "send" ? (
            <PressableScale
              accessibilityLabel={t("Send")}
              accessibilityRole="button"
              accessibilityState={{ disabled: presentation.isDisabled || isUploadingAttachments }}
              disabled={presentation.isDisabled || isUploadingAttachments}
              onPress={onSend}
              style={[
                styles.pillButton,
              ]}
              testID="composer.sendButton"
            >
              <Reanimated.View
                entering={ZoomIn.duration(140)}
                style={[
                  styles.sendDisc,
                  presentation.isDisabled || isUploadingAttachments ? styles.sendButtonDisabled : null,
                ]}
              >
                <Ionicons color="#FFFFFF" name="arrow-up" size={20} />
              </Reanimated.View>
            </PressableScale>
          ) : (
            <PressableScale
              accessibilityLabel={
                rightButton === "stopRecording" ? t("Stop recording") : t("Voice input")
              }
              accessibilityRole="button"
              onPress={handleMicToggle}
              style={styles.pillButton}
              testID={rightButton === "stopRecording" ? "composer.stopRecordingButton" : "composer.micButton"}
            >
              {rightButton === "stopRecording" ? (
                <Reanimated.View
                  entering={ZoomIn.duration(140)}
                  key="stop"
                  style={[styles.sendDisc, styles.micButtonRecording]}
                >
                  <Ionicons color="#FFFFFF" name="stop" size={18} />
                </Reanimated.View>
              ) : (
                <Reanimated.View entering={ZoomIn.duration(140)} key="mic">
                  <Ionicons color={colors.onyx} name="mic-outline" size={24} />
                </Reanimated.View>
              )}
            </PressableScale>
          )}
          <ComposerAgentButton
            accessibilityLabel={t("Agents, {{count}} selected", { count: agentCount })}
            agent={selectedAgents[0] ?? null}
            count={agentCount}
            onPress={onOpenAgents}
            style={styles.disc}
            testID="composer.agentButton"
          />
        </Pressable>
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
    <Reanimated.View entering={FadeIn.duration(160)} style={styles.attachmentTile}>
      {isImage && attachment.publicUrl ? (
        <Image
          accessibilityLabel={label}
          cachePolicy="memory-disk"
          contentFit="cover"
          recyclingKey={attachment.path}
          source={{ uri: attachment.publicUrl }}
          transition={150}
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
        <PressableScale
          accessibilityLabel={t("Remove {{value}}", { value: label })}
          accessibilityRole="button"
          hitSlop={6}
          onPress={onRemove}
          style={styles.attachmentRemoveButton}
        >
          <Ionicons color={colors.paper} name="close" size={12} />
        </PressableScale>
      ) : null}
    </Reanimated.View>
  );
}

/** The `+` and the mic/send/stop inside the pill. */
const PILL_BUTTON_SIZE = 44;

const styles = StyleSheet.create({
  uploadingOverlay: {
    bottom: 0,
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
    alignItems: "center",
    backgroundColor: "rgba(34,32,29,0.35)",
    justifyContent: "center",
  },
  bar: {
    alignItems: "flex-end",
    flexDirection: "row",
    gap: 10,
  },
  // Inside the pill, flush right; its margins keep the resting pill 56 tall.
  disc: {
    marginLeft: 2,
    marginVertical: COMPOSER_DISC_INSET,
  },
  micButtonRecording: {
    backgroundColor: hai.cinnabarDeep,
  },
  pill: {
    alignItems: "flex-end",
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: COMPOSER_BAR_HEIGHT / 2,
    borderWidth: StyleSheet.hairlineWidth,
    flex: 1,
    flexDirection: "row",
    minHeight: COMPOSER_BAR_HEIGHT,
    paddingLeft: 6,
    paddingRight: COMPOSER_DISC_INSET,
    ...shadows.composer,
  },
  pillButton: {
    alignItems: "center",
    height: PILL_BUTTON_SIZE,
    justifyContent: "center",
    marginVertical: (COMPOSER_BAR_HEIGHT - PILL_BUTTON_SIZE) / 2,
    width: PILL_BUTTON_SIZE,
  },
  pillField: {
    flex: 1,
    justifyContent: "center",
    minHeight: COMPOSER_BAR_HEIGHT,
    paddingHorizontal: 4,
    paddingVertical: 15,
  },
  sendDisc: {
    alignItems: "center",
    backgroundColor: hai.cinnabar,
    borderRadius: 18,
    height: 36,
    justifyContent: "center",
    width: 36,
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
