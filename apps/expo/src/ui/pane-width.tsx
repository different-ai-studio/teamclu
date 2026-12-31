import { createContext, useContext, type ReactNode } from "react";
import { useWindowDimensions } from "react-native";

/**
 * Carries the rendered width of a split-layout column down to children that
 * size elements against their container (such as `SessionMessageRow` bubbles).
 * Falls back to the full window width when mounted outside a split pane.
 */
const PaneWidthContext = createContext<number | null>(null);

export function PaneWidthProvider({
  width,
  children,
}: {
  width: number;
  children: ReactNode;
}) {
  return (
    <PaneWidthContext.Provider value={width}>
      {children}
    </PaneWidthContext.Provider>
  );
}

export function usePaneWidth(): number {
  const paneWidth = useContext(PaneWidthContext);
  const { width: windowWidth } = useWindowDimensions();
  return paneWidth !== null && paneWidth > 0 ? paneWidth : windowWidth;
}
