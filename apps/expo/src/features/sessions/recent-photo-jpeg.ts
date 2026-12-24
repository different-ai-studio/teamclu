import * as FileSystem from "expo-file-system/legacy";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

import { fitWithin, UPLOAD_JPEG_QUALITY } from "./image-fit";

export type UploadableImage = {
  uri: string;
  /** Pixel size, when the source reports one; read from the image otherwise. */
  width?: number;
  height?: number;
  mime?: string;
};

/** Mimes re-encoding would break (animation) or that aren't pictures we can read. */
function keepsOriginal(mime: string | undefined): boolean {
  if (!mime) return false;
  return !mime.startsWith("image/") || mime === "image/gif";
}

/**
 * The copy of a picture a chat sends: JPEG, longest edge capped at
 * `MAX_UPLOAD_IMAGE_DIMENSION`. Every way into the composer — camera, album,
 * recent row, paste, an image picked as a file — goes through here, so the
 * 12MP original (3–5MB, HEIC on an iPhone) never goes up; that is what timed
 * out on mobile links. Anything that isn't an image, a GIF, or a picture
 * that won't decode goes up as it is.
 */
export async function toUploadableJpeg(
  image: UploadableImage,
  /** Longest edge; avatars pass a smaller cap than chat pictures. */
  maxDimension?: number,
): Promise<{ uri: string; mime?: string }> {
  if (keepsOriginal(image.mime)) return { uri: image.uri, mime: image.mime };
  try {
    // Size known (camera, album, recent row): one decode, straight to the
    // capped size. Unknown (a file, a paste): decode once to learn it.
    let width = image.width;
    let height = image.height;
    let rendered = width && height ? null : await ImageManipulator.manipulate(image.uri).renderAsync();
    width ??= rendered?.width;
    height ??= rendered?.height;
    const resize = fitWithin(width, height, maxDimension);
    if (resize || !rendered) {
      const context = ImageManipulator.manipulate(image.uri);
      if (resize) context.resize(resize);
      rendered = await context.renderAsync();
    }
    const saved = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: UPLOAD_JPEG_QUALITY });
    return { uri: saved.uri, mime: "image/jpeg" };
  } catch {
    return { uri: image.uri, mime: image.mime };
  }
}

/**
 * A pasted image arrives as base64; put it in a file so it can take the same
 * path as a picked one.
 */
export async function pastedImageToFile(data: string): Promise<{ uri: string; mime: string }> {
  const match = /^data:([^;,]+)?(;base64)?,/.exec(data);
  const mime = match?.[1] ?? "image/jpeg";
  const base64 = match ? data.slice(match[0].length) : data;
  const ext = mime === "image/png" ? "png" : "jpg";
  const uri = `${FileSystem.cacheDirectory}pasted-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await FileSystem.writeAsStringAsync(uri, base64, { encoding: FileSystem.EncodingType.Base64 });
  return { uri, mime };
}
