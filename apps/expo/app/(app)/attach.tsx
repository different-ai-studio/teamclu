import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { useOnboarding } from "../_layout";
import { uploadAttachment } from "../../src/features/sessions/attachment-upload";
import { useAppsFeatureEnabled } from "../../src/features/apps/use-apps-feature";
import { setNewSessionDraftFiles } from "../../src/features/sessions/new-session-draft-files";
import {
  appendPendingAttachment,
  beginAttachmentUpload,
  endAttachmentUpload,
} from "../../src/features/sessions/pending-attachments";
import { selectionTick } from "../../src/lib/haptics";
import { showToast } from "../../src/ui/Toast";
import { loadRecentPhotos } from "../../src/features/sessions/recent-photos";
import { toUploadableJpeg } from "../../src/features/sessions/recent-photo-jpeg";
import {
  AttachmentDrawerSheet,
  type AttachmentSource,
  type PlusSheetQuickAction,
  type RecentPhoto,
} from "../../src/features/sessions/screens/AttachmentDrawerSheet";
import { cloudAccessToken } from "../../src/lib/cloud-api/client";
import { cloudAuth } from "../../src/lib/auth/cloud-auth";
import { PermissionPrimerSheet } from "../../src/ui/PermissionPrimerSheet";

type PickedAsset = {
  uri: string;
  mime?: string;
};

/**
 * The picker's quality setting re-encodes but keeps every pixel, so a camera
 * frame still went up at 12MP. The picker hands over the original (quality 1,
 * no double encode) and `toUploadableJpeg` makes the one send copy.
 */
function toPickedImage(asset: ImagePicker.ImagePickerAsset): Promise<PickedAsset> {
  if (asset.type === "video") return Promise.resolve({ uri: asset.uri, mime: asset.mimeType ?? undefined });
  return toUploadableJpeg({
    uri: asset.uri,
    width: asset.width,
    height: asset.height,
    mime: asset.mimeType ?? undefined,
  });
}

/**
 * The composer's `+` sheet. From a session (`?sessionId=`) a picked file
 * uploads into that session's tray; from the home bar (`?target=new-session`)
 * there is no session yet, so the picked files ride along to New Session,
 * which uploads them once it has created one.
 */
export default function AttachRoute() {
  const { t } = useTranslation();
  const router = useRouter();
  const { state } = useOnboarding();
  const params = useLocalSearchParams<{ sessionId?: string; target?: string }>();
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : null;
  const forNewSession = params.target === "new-session";
  const teamId = state.currentTeam?.id ?? "";
  const appsEnabled = useAppsFeatureEnabled();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [primer, setPrimer] = useState<"camera" | "photos" | null>(null);
  const [recentPhotos, setRecentPhotos] = useState<RecentPhoto[]>([]);

  useEffect(() => {
    let cancelled = false;
    void loadRecentPhotos().then((photos) => {
      if (!cancelled) setRecentPhotos(photos);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const quickActions: PlusSheetQuickAction[] = [
    ...(appsEnabled
      ? [
          {
            key: "addApp",
            label: t("Add App"),
            iconName: "apps-outline" as const,
            onPress: () => router.replace("/(app)/new-team-app"),
          },
        ]
      : []),
    {
      key: "inviteMember",
      label: t("Invite Member"),
      iconName: "person-add-outline",
      onPress: () => router.replace("/(app)/invite"),
    },
  ];

  const persist = async (assets: PickedAsset[]) => {
    if (forNewSession) {
      setNewSessionDraftFiles(assets);
      router.replace("/(app)/new-session");
      return;
    }
    if (!teamId || !sessionId) {
      setErrorMessage(t("Open a session before attaching files."));
      return;
    }
    // Close at once, like 灵光: the files upload behind the sheet, shown as
    // spinner tiles in the composer's tray until each one lands.
    if (isUploading) return;
    setIsUploading(true);
    const uploads = assets.map((asset) => ({
      asset,
      id: beginAttachmentUpload(teamId, sessionId, asset.uri, asset.mime),
    }));
    router.back();
    for (const { asset, id } of uploads) {
      try {
        const uploaded = await uploadAttachment({
          getAccessToken: cloudAccessToken(cloudAuth),
          teamId,
          sessionId,
          localUri: asset.uri,
          fallbackMime: asset.mime ?? "application/octet-stream",
        });
        appendPendingAttachment(teamId, sessionId, uploaded);
      } catch (err) {
        showToast("error", err instanceof Error ? err.message : t("Couldn't upload the file."));
      } finally {
        endAttachmentUpload(teamId, sessionId, id);
      }
    }
  };

  const launchCamera = async () => {
    try {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) {
        setErrorMessage(t("Camera permission denied."));
        return;
      }
      const result = await ImagePicker.launchCameraAsync({
        allowsEditing: false,
        quality: 1,
      });
      if (result.canceled || result.assets.length === 0) return;
      await persist(await Promise.all(result.assets.map(toPickedImage)));
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t("Couldn't open the camera."));
    }
  };

  const launchPhotos = async () => {
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        setErrorMessage(t("Photo library permission denied."));
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        allowsEditing: false,
        allowsMultipleSelection: true,
        selectionLimit: 5,
        quality: 1,
      });
      if (result.canceled || result.assets.length === 0) return;
      await persist(await Promise.all(result.assets.map(toPickedImage)));
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t("Couldn't open the picker."));
    }
  };

  const handlePick = async (source: AttachmentSource) => {
    setErrorMessage(null);
    if (source === "files") {
      try {
        const result = await DocumentPicker.getDocumentAsync({
          copyToCacheDirectory: true,
          multiple: false,
        });
        if (result.canceled || result.assets.length === 0) return;
        // An image picked as a file is shrunk like a photo; others go as is.
        await persist(
          await Promise.all(
            result.assets.map((asset) =>
              toUploadableJpeg({ uri: asset.uri, mime: asset.mimeType ?? undefined }),
            ),
          ),
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : t("Couldn't open the picker."));
      }
      return;
    }

    setPrimer(source === "camera" ? "camera" : "photos");
  };

  const handlePrimerContinue = async () => {
    const which = primer;
    setPrimer(null);
    if (which === "camera") {
      await launchCamera();
    } else if (which === "photos") {
      await launchPhotos();
    }
  };

  return (
    <>
      <AttachmentDrawerSheet
        busy={isUploading}
        errorMessage={errorMessage}
        onPickRecentPhoto={(photo) => {
          if (isUploading) return;
          selectionTick();
          setErrorMessage(null);
          // The row hands over the library original (HEIC on iPhone).
          void toUploadableJpeg(photo).then((asset) => persist([asset]));
        }}
        onPickSource={handlePick}
        quickActions={quickActions}
        recentPhotos={recentPhotos}
      />
      <PermissionPrimerSheet
        body={
          primer === "camera"
            ? t("TeamClu needs the camera to capture and attach photos or videos to your sessions.")
            : t("TeamClu needs the photo library so you can choose images and videos to attach.")
        }
        ctaLabel={t("Continue")}
        iconName={primer === "camera" ? "camera-outline" : "images-outline"}
        onCancel={() => setPrimer(null)}
        onContinue={handlePrimerContinue}
        title={primer === "camera" ? t("Allow camera access") : t("Allow photo library access")}
        visible={primer !== null}
      />
    </>
  );
}
