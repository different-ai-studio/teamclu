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
 * What to try, in order, for one avatar:
 * 1. the resized copy (`/v1/attachments/thumbnail`), cached per size;
 * 2. the stored object through the API (`/v1/attachments/:path?bucket=`),
 *    for when the resize is unavailable — expo-image still decodes it down
 *    to the view, and it is cached once, not per size;
 * 3. the public object URL.
 * The second step exists because the public URL is not always reachable: on
 * Hangzhou prod its host has no `/storage` route (503) while the API answers.
 *
 * Empty only while the token is still being read for a URL in storage, so
 * nothing is fetched just to be replaced a moment later. Anything outside the
 * avatars bucket, or a signed-out viewer, gets the URL as it is.
 */
export function avatarImageSources(args: {
  url: string;
  pixels: number;
  baseUrl: string | null;
  token: string | null | undefined;
}): AvatarSource[] {
  const { url, pixels, baseUrl, token } = args;
  const plain: AvatarSource = { uri: url, cacheKey: url };
  const location = storageLocation(url);
  if (!location || location.bucket !== "avatars" || !baseUrl) return [plain];
  if (token === undefined) return [];
  if (token === null) return [plain];
  const base = baseUrl.replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${token}` };
  const query = new URLSearchParams({
    path: location.path,
    bucket: location.bucket,
    width: String(pixels),
  });
  return [
    {
      uri: `${base}/v1/attachments/thumbnail?${query.toString()}`,
      cacheKey: `${url}@${pixels}`,
      headers,
    },
    {
      uri: `${base}/v1/attachments/${encodeURIComponent(location.path)}?bucket=${encodeURIComponent(location.bucket)}`,
      cacheKey: `${url}@original`,
      headers,
    },
    plain,
  ];
}
