import { useEffect, useState, useSyncExternalStore } from "react";
import type { ImageURISource } from "react-native";

import { cloudApiBaseUrl, cloudAccessToken } from "../../../lib/cloud-api/client";
import { cloudAuth } from "../../../lib/auth/cloud-auth";
import {
  forgetLocalAttachmentFile,
  localAttachmentFilesVersion,
  localAttachmentRegistry,
  localUriForAttachment,
  subscribeLocalAttachmentFiles,
} from "../local-attachment-files";

const getAccessToken = cloudAccessToken(cloudAuth);

/** `GET /v1/attachments/:path` is caller-scoped: it answers 401 without the bearer. */
export function needsCloudAuth(url: string): boolean {
  let base: string;
  try {
    base = cloudApiBaseUrl().replace(/\/+$/, "");
  } catch {
    return false;
  }
  return url.startsWith(`${base}/v1/attachments/`);
}

/**
 * The image source for an attachment URL. A file this device uploaded in this
 * run shows from the local file (`local-attachment-files`). Otherwise a public
 * object URL loads as is; a file known only by its bucket path (an iOS upload)
 * goes through the Cloud API with the user's token, so the source stays null
 * until it is read.
 */
export function useAttachmentImageSource(url: string): ImageURISource | null {
  useSyncExternalStore(subscribeLocalAttachmentFiles, localAttachmentFilesVersion, localAttachmentFilesVersion);
  const localUri = localUriForAttachment(url, localAttachmentRegistry());
  const authed = !localUri && needsCloudAuth(url);
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    if (!authed) return;
    let live = true;
    void getAccessToken()
      .then((value) => {
        if (live) setToken(value);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [authed, url]);
  if (localUri) return { uri: localUri };
  if (!authed) return { uri: url };
  return token ? { uri: url, headers: { Authorization: `Bearer ${token}` } } : null;
}

/**
 * An image's `onError`: a local file that would not load is forgotten, so the
 * source falls back to the remote URL.
 */
export function handleAttachmentImageError(source: ImageURISource | null): void {
  if (source?.uri && !/^https?:\/\//i.test(source.uri)) forgetLocalAttachmentFile(source.uri);
}
