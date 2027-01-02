import { createContext, useContext, type ReactNode } from "react";
import { initialWindowMetrics, useSafeAreaInsets } from "react-native-safe-area-context";

/**
 * Carries the window's live top safe-area inset across the root `SafeAreaView`
 * in `app/_layout.tsx`.
 *
 * The root `SafeAreaView` consumes the top edge so descendant screens read `0`
 * from `useSafeAreaInsets().top`, while `KeyboardAvoidingView` on iOS needs the
 * window's current top inset to offset keyboard coordinates. Reading
 * `initialWindowMetrics` instead stayed frozen at the launch orientation's
 * portrait inset after rotating to landscape.
 */
const WindowTopInsetContext = createContext<number | null>(null);

export function WindowTopInsetProvider({ children }: { children: ReactNode }) {
  const { top } = useSafeAreaInsets();
  return (
    <WindowTopInsetContext.Provider value={top}>
      {children}
    </WindowTopInsetContext.Provider>
  );
}

export function useWindowTopInset(): number {
  const liveTop = useContext(WindowTopInsetContext);
  return liveTop ?? initialWindowMetrics?.insets.top ?? 0;
}
