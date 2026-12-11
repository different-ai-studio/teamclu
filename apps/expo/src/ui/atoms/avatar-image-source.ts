/**
 * Where an avatar's pixels come from, at the size it is drawn.
 *
 * Avatars live in the public `avatars` bucket and their URL is the stored
 * object — often a phone photo of several MB. Loading that for a 40pt circle
 * is what made lists slow. The Cloud API serves a resized copy
 * (`GET /v1/attachments/thumbnail`, imgproxy behind it) when given the bucket
 * path and a width; it wants the bearer, as every `/v1` route does.
 *
 * Widths snap to a few steps — the same as iOS `AvatarImageSize` — so the
 * disk cache holds a handful of copies per person, keyed by object URL and
 * size, never by token.
 */
export const AVATAR_PIXEL_STEPS = [64, 128, 192, 256, 512] as const;

export function avatarPixelSize(points: number, scale: number): number {
  const wanted = Math.ceil(points * Math.max(scale, 1));
  return AVATAR_PIXEL_STEPS.find((step) => step >= wanted) ?? AVATAR_PIXEL_STEPS[AVATAR_PIXEL_STEPS.length - 1];
}

/** `…/storage/v1/object/public/<bucket>/<path>` → its bucket and decoded path. */
export function storageLocation(url: string): { bucket: string; path: string } | null {
  const marker = "/storage/v1/object/public/";
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const at = pathname.indexOf(marker);
  if (at < 0) return null;
  const rest = pathname.slice(at + marker.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  let path: string;
  try {
    path = decodeURIComponent(rest.slice(slash + 1));
  } catch {
    return null;
  }
  return { bucket: rest.slice(0, slash), path };
}

export type AvatarSource = {
  uri: string;
  cacheKey: string;
  headers?: Record<string, string>;
};

/**
 * The resized copy when the URL is an avatar in storage and a token is at
 * hand; otherwise the object itself (expo-image still decodes it down to the
 * view). `null` only while the token is still being read for a resizable URL,
 * so the original is never fetched just to be replaced a moment later.
 */
export function avatarImageSource(args: {
  url: string;
  pixels: number;
  baseUrl: string | null;
  token: string | null | undefined;
}): AvatarSource | null {
  const { url, pixels, baseUrl, token } = args;
  const location = storageLocation(url);
  if (!location || location.bucket !== "avatars" || !baseUrl) {
    return { uri: url, cacheKey: url };
  }
  if (token === undefined) return null;
  if (token === null) return { uri: url, cacheKey: url };
  const query = new URLSearchParams({
    path: location.path,
    bucket: location.bucket,
    width: String(pixels),
  });
  return {
    uri: `${baseUrl.replace(/\/+$/, "")}/v1/attachments/thumbnail?${query.toString()}`,
    cacheKey: `${url}@${pixels}`,
    headers: { Authorization: `Bearer ${token}` },
  };
}
