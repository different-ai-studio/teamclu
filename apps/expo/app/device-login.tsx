import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";

import {
  createDeviceLoginClient,
  parseDeviceLoginPayload,
} from "../src/features/onboarding/device-login";
import { DeviceLoginScreen } from "../src/features/onboarding/screens/DeviceLoginScreen";
import { cloudApiBaseUrl } from "../src/lib/cloud-api/client";
import { setCloudApiUrlOverride } from "../src/lib/cloud-api/cloud-api-url";
import { ApertureSplashScreen } from "../src/features/onboarding/screens/ApertureSplashScreen";

import { routeToHref, useOnboarding } from "./_layout";

/**
 * 扫码登录 (#2322). Opened from the auth screen, or by a
 * `…://device-login?code=…(&server=…)` link (`+native-intent` rewrites it
 * here), in which case the code is claimed after confirmation without scanning.
 */
export default function DeviceLoginRoute() {
  const router = useRouter();
  const { controller, state, applyServerChange } = useOnboarding();
  const { code, server } = useLocalSearchParams<{ code?: string; server?: string }>();
  const [isFocused, setIsFocused] = useState(true);
  const initialPayload = useMemo(() => {
    if (typeof code !== "string") return null;
    const query =
      typeof server === "string" && server.trim()
        ? `code=${encodeURIComponent(code)}&server=${encodeURIComponent(server)}`
        : `code=${encodeURIComponent(code)}`;
    return parseDeviceLoginPayload(`device-login?${query}`);
  }, [code, server]);
  const client = useMemo(() => createDeviceLoginClient({ baseUrl: cloudApiBaseUrl() }), []);
  const currentServer = useCallback(() => {
    try {
      return cloudApiBaseUrl();
    } catch {
      return null;
    }
  }, []);
  const adoptServer = useCallback(
    async (nextServer: string) => {
      await setCloudApiUrlOverride(nextServer);
      await applyServerChange();
    },
    [applyServerChange],
  );

  useFocusEffect(
    useCallback(() => {
      setIsFocused(true);
      return () => setIsFocused(false);
    }, []),
  );

  // A cold start from the deep link lands here before the launch bootstrap
  // knows whether someone is already signed in.
  if (state.route === "loading") return <ApertureSplashScreen />;
  if (state.route !== "needsAuth") {
    const href = routeToHref(state.route);
    return <Redirect href={href ?? "/"} />;
  }

  return (
    <DeviceLoginScreen
      adopt={controller.signInWithDeviceLogin}
      adoptServer={adoptServer}
      client={client}
      currentServer={currentServer}
      initialCode={initialPayload?.code ?? null}
      initialServer={initialPayload?.server ?? null}
      isFocused={isFocused}
      onBack={() => {
        if (router.canGoBack()) {
          router.back();
        } else {
          router.replace("/auth");
        }
      }}
    />
  );
}
