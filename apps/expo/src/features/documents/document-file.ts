import { Buffer } from "buffer";
import * as FileSystem from "expo-file-system/legacy";
import * as IntentLauncher from "expo-intent-launcher";

import {
  cacheSafeFileName,
  fileNameFromPath,
  isInAppReadable,
  isLegacyEncryptedBlob,
  mimeTypeForFile,
  type TeamDocumentsApi,
} from "./team-documents-api";

// Intent.FLAG_GRANT_READ_URI_PERMISSION: the viewer app reads the file through
// our FileProvider content:// URI, not the private cache path.
const FLAG_GRANT_READ_URI_PERMISSION = 1;

/** Past this a text file is cut for display; the whole file stays in the cache. */
export const MAX_INLINE_TEXT_CHARS = 200_000;

export type FetchedDocument = {
  /** `file://` URI of the downloaded copy in the cache. */
  uri: string;
  /** The cache folder holding it, for WebView read access on iOS. */
  directoryUri: string;
  name: string;
  /** Legacy `AMXC` envelope — the bytes are ciphertext this client cannot open. */
  legacyEncrypted: boolean;
  /** File text for `.md` / `.markdown` / `.txt`, else null. */
  text: string | null;
  /** True when `text` was cut at `MAX_INLINE_TEXT_CHARS`. */
  textTruncated: boolean;
};

/** Small stable hash so two `README.md` in different folders do not collide. */
function pathKey(path: string): string {
  let hash = 5381;
  for (let i = 0; i < path.length; i += 1) {
    hash = ((hash << 5) + hash + path.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

async function readHead(uri: string): Promise<Uint8Array> {
  try {
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
      position: 0,
      length: 5,
    });
    return new Uint8Array(Buffer.from(base64, "base64"));
  } catch {
    // An empty file has no head to read; it is not an envelope either.
    return new Uint8Array();
  }
}

/**
 * Downloads one team file into the cache under its own name (the share sheet
 * and the viewer app show that name), then checks whether it is a legacy
 * encrypted blob and, for text formats, reads it.
 */
export async function fetchTeamDocument(args: {
  api: TeamDocumentsApi;
  teamId: string;
  path: string;
}): Promise<FetchedDocument> {
  const { api, teamId, path } = args;
  const download = await api.getDownload(teamId, path);
  const cacheRoot = FileSystem.cacheDirectory;
  if (!cacheRoot) throw new Error("No cache directory on this device.");

  const name = fileNameFromPath(download.path || path);
  const directoryUri = `${cacheRoot}team-documents/${pathKey(path)}/`;
  await FileSystem.makeDirectoryAsync(directoryUri, { intermediates: true }).catch(() => {
    // Already there.
  });
  // Percent-encode the segment: names are often CJK or contain spaces, and
  // both platforms decode the URI path back to the real name on disk.
  const target = `${directoryUri}${encodeURIComponent(cacheSafeFileName(name))}`;
  const result = await FileSystem.downloadAsync(download.downloadUrl, target);
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`Download failed (HTTP ${result.status}).`);
  }

  const legacyEncrypted = isLegacyEncryptedBlob(await readHead(result.uri));
  let text: string | null = null;
  let textTruncated = false;
  if (!legacyEncrypted && isInAppReadable(name)) {
    const full = await FileSystem.readAsStringAsync(result.uri, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    textTruncated = full.length > MAX_INLINE_TEXT_CHARS;
    text = textTruncated ? full.slice(0, MAX_INLINE_TEXT_CHARS) : full;
  }

  return { uri: result.uri, directoryUri, name, legacyEncrypted, text, textTruncated };
}

/**
 * Android: hand the file to whichever installed app views its type (the
 * system chooser when several do). Throws when none does.
 */
export async function openWithAndroidViewer(fileUri: string, name: string): Promise<void> {
  const contentUri = await FileSystem.getContentUriAsync(fileUri);
  await IntentLauncher.startActivityAsync("android.intent.action.VIEW", {
    data: contentUri,
    flags: FLAG_GRANT_READ_URI_PERMISSION,
    type: mimeTypeForFile(name),
  });
}
