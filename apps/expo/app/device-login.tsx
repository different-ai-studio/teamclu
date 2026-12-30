import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";

import {
  createDeviceLoginClient,
  parseDeviceLoginCode,
} from "../src/features/onboarding/device-login";
import { DeviceLoginScreen } from "../src/features/onboarding/screens/DeviceLoginScreen";
import { cloudApiBaseUrl } from "../src/lib/cloud-api/client";
import { ApertureSplashScreen } from "../src/features/onboarding/screens/ApertureSplashScreen";

import { routeToHref, useOnboarding } from "./_layout";

/**
 * 扫码登录 (#2322). Opened from the auth screen, or by a
 * `…://device-login?code=…` link (`+native-intent` rewrites it here), in which
 * case the code is claimed without scanning.
 */
export default function DeviceLoginRoute() {
  const router = useRouter();
  const { controller, state } = useOnboarding();
  const { code } = useLocalSearchParams<{ code?: string }>();
  const [isFocused, setIsFocused] = useState(true);
  const initialCode = parseDeviceLoginCode(
    typeof code === "string" ? `device-login?code=${encodeURIComponent(code)}` : null,
  );
  const client = useMemo(() => createDeviceLoginClient({ baseUrl: cloudApiBaseUrl() }), []);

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
      client={client}
      initialCode={initialCode}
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
