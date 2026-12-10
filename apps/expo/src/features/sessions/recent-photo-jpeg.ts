import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

import { fitWithin } from "./image-fit";
import type { RecentPhoto } from "./screens/AttachmentDrawerSheet";

/** Same quality the image picker tiles use. */
const JPEG_QUALITY = 0.85;

/**
 * Re-encodes a recent-row photo as JPEG, its longest edge capped, before it
 * is uploaded. The row hands over the library original — HEIC on an iPhone,
 * which agents and other clients can't reliably read, and often far larger
 * than the prompt needs. If the conversion fails the original goes up as is.
 */
export async function toUploadableJpeg(
  photo: RecentPhoto,
): Promise<{ uri: string; mime?: string }> {
  try {
    const context = ImageManipulator.manipulate(photo.uri);
    const resize = fitWithin(photo.width, photo.height);
    if (resize) context.resize(resize);
    const image = await context.renderAsync();
    const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: JPEG_QUALITY });
    return { uri: saved.uri, mime: "image/jpeg" };
  } catch {
    return { uri: photo.uri };
  }
}
