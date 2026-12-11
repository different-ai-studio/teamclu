import { Image, type ImageStyle } from "expo-image";
import { useEffect, useMemo, useState } from "react";
import { PixelRatio, type StyleProp } from "react-native";

import { cloudAuth } from "../../lib/auth/cloud-auth";
import { cloudAccessToken, cloudApiBaseUrl } from "../../lib/cloud-api/client";
import { avatarImageSources, avatarPixelSize } from "./avatar-image-source";

const getAccessToken = cloudAccessToken(cloudAuth);

// Read once and shared: a list of 50 avatars should not ask for it 50 times,
// and after the first read every avatar resolves on its first render.
let cachedToken: string | null | undefined;
let pendingToken: Promise<string | null> | null = null;

function readToken(): Promise<string | null> {
  pendingToken ??= getAccessToken()
    .catch(() => null)
    .then((token) => {
      cachedToken = token;
      // Tokens rotate; read again next time rather than keep a stale one.
      setTimeout(() => {
        pendingToken = null;
      }, 60_000);
      return token;
    });
  return pendingToken;
}

function baseUrlOrNull(): string | null {
  try {
    return cloudApiBaseUrl();
  } catch {
    return null;
  }
}

export type AvatarImageProps = {
  uri: string;
  /** Edge of the avatar as drawn, in points. Picks the cached size. */
  size: number;
  style?: StyleProp<ImageStyle>;
  accessibilityLabel?: string;
};

/**
 * A remote avatar at its drawn size (see `avatar-image-source`). Falls back to
 * the stored object when the resize is unavailable — a deployment without
 * imgproxy, or an older Cloud API — so an avatar never goes missing.
 */
export function AvatarImage({ uri, size, style, accessibilityLabel }: AvatarImageProps) {
  const [token, setToken] = useState<string | null | undefined>(cachedToken);
  // Which of the sources is being tried; moves on when one fails.
  const [attempt, setAttempt] = useState(0);
  const pixels = avatarPixelSize(size, PixelRatio.get());

  useEffect(() => {
    setAttempt(0);
    if (token !== undefined) return;
    let live = true;
    void readToken().then((value) => {
      if (live) setToken(value);
    });
    return () => {
      live = false;
    };
  }, [uri, token]);

  const sources = useMemo(
    () => avatarImageSources({ url: uri, pixels, baseUrl: baseUrlOrNull(), token }),
    [uri, pixels, token],
  );
  const source = sources[attempt];
  if (!source) return null;
  return (
    <Image
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="image"
      cachePolicy="memory-disk"
      contentFit="cover"
      onError={() => setAttempt((n) => n + 1)}
      recyclingKey={`${uri}@${pixels}`}
      source={source}
      style={style}
      transition={150}
    />
  );
}

export default AvatarImage;
