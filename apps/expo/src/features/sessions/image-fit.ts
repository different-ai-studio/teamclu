/** Longest edge an uploaded photo keeps — the iOS app's cap (#710). */
export const MAX_UPLOAD_IMAGE_DIMENSION = 2048;

/**
 * The resize that brings a photo's longest edge down to `max`, as the one
 * dimension to pass to the image manipulator (it keeps the aspect ratio).
 * Null when the photo already fits or its size is unknown.
 */
export function fitWithin(
  width: number | undefined,
  height: number | undefined,
  max = MAX_UPLOAD_IMAGE_DIMENSION,
): { width: number } | { height: number } | null {
  if (!width || !height || width <= 0 || height <= 0) return null;
  if (Math.max(width, height) <= max) return null;
  return width >= height ? { width: max } : { height: max };
}
