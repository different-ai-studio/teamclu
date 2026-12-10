import * as MediaLibrary from "expo-media-library/legacy";
import { Platform } from "react-native";

import type { RecentPhoto } from "./screens/AttachmentDrawerSheet";

/**
 * The library's newest photos for the plus sheet's row, after 灵光's sheet.
 * Asks for photo access the first time (as that sheet does); denied, limited
 * to nothing, or failing in any way, it resolves to an empty list and the
 * sheet shows just the three source tiles.
 *
 * iOS hands out `ph://` asset URIs, which React Native's `Image` cannot draw
 * and the uploader cannot read, so each one is resolved to its local file.
 * A photo that lives only in iCloud has none and is left out rather than
 * downloaded.
 */
export async function loadRecentPhotos(limit = 24): Promise<RecentPhoto[]> {
  try {
    let permission = await MediaLibrary.getPermissionsAsync(false, ["photo"]);
    if (!permission.granted && permission.status === "undetermined" && permission.canAskAgain) {
      permission = await MediaLibrary.requestPermissionsAsync(false, ["photo"]);
    }
    if (!permission.granted) return [];

    const page = await MediaLibrary.getAssetsAsync({
      first: limit,
      mediaType: MediaLibrary.MediaType.photo,
      sortBy: [[MediaLibrary.SortBy.creationTime, false]],
    });
    const resolved = await Promise.all(
      page.assets.map(async (asset): Promise<RecentPhoto | null> => {
        if (Platform.OS !== "ios" && asset.uri.startsWith("file://")) {
          return { id: asset.id, uri: asset.uri, width: asset.width, height: asset.height };
        }
        try {
          const info = await MediaLibrary.getAssetInfoAsync(asset, { shouldDownloadFromNetwork: false });
          return info.localUri
            ? { id: asset.id, uri: info.localUri, width: asset.width, height: asset.height }
            : null;
        } catch {
          return null;
        }
      }),
    );
    return resolved.filter((photo): photo is RecentPhoto => photo !== null);
  } catch {
    return [];
  }
}
