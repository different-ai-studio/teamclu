import type { ModalProps } from "react-native";

/**
 * Pure responsive layout helpers shared across Expo screens and modals so
 * rotation / landscape behavior stays aligned with the iOS client and can be
 * covered directly in Vitest without a React Native runtime.
 */

/**
 * Orientations passed to React Native `<Modal>` so iOS modals rotate alongside
 * Android (without this prop, iOS defaults `<Modal>` to portrait-only).
 * Mirrors `apps/ios/AMUXApp/Info.plist` `UISupportedInterfaceOrientations`.
 */
export const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps["supportedOrientations"]> = [
  "portrait",
  "portrait-upside-down",
  "landscape",
  "landscape-left",
  "landscape-right",
];

/**
 * Width at which a viewport enters regular-width sizing (bubbles, sheets).
 * Aligned with Android `sw600dp` and Material 3 Medium width class.
 */
export const REGULAR_WIDTH_BREAKPOINT = 600;

/**
 * Minimum width for side-by-side split layout.
 * Aligned with Android Material 3 Expanded window size class (`>= 840dp`) so
 * 8"–11" tablets in portrait (e.g. 674dp–834dp) keep the single-pane phone
 * flow instead of cramping a ~260dp list column beside the chat pane.
 */
export const SPLIT_LAYOUT_MIN_WIDTH = 840;

/**
 * Width at which all three columns (sidebar, list, detail) sit side-by-side.
 * Matches iOS `SessionsHome.threeColumnMinWidth = 1000`.
 */
export const THREE_COLUMN_MIN_WIDTH = 1000;

export type SplitLayoutMode = "compact" | "twoColumn" | "threeColumn";

/**
 * Height below which a landscape phone has very tight vertical room (~360–430dp
 * usable height) and tall vertical stacks should switch to a compact or
 * side-by-side arrangement.
 */
export const COMPACT_LANDSCAPE_MAX_HEIGHT = 520;

export function isRegularWidth(width: number): boolean {
  return width >= REGULAR_WIDTH_BREAKPOINT;
}

export function splitLayoutMode(width: number): SplitLayoutMode {
  if (width >= THREE_COLUMN_MIN_WIDTH) return "threeColumn";
  if (width >= SPLIT_LAYOUT_MIN_WIDTH) return "twoColumn";
  return "compact";
}

/**
 * Persistent left navigation sidebar width in three-column split layout.
 * Matches iOS `.navigationSplitViewColumnWidth(min: 200, ideal: 236, max: 280)`.
 */
export function splitSidebarWidth(windowWidth: number): number {
  return Math.min(280, Math.max(200, Math.round(windowWidth * 0.21)));
}

/**
 * Middle list column width in split layout.
 * Three-column aligns with iOS `min: 300, ideal: 360, max: 440`; two-column
 * scales down cleanly on landscape phones so the detail column stays spacious.
 */
export function splitListColumnWidth(windowWidth: number): number {
  if (windowWidth >= THREE_COLUMN_MIN_WIDTH) {
    return Math.min(400, Math.max(300, Math.round(windowWidth * 0.3)));
  }
  return Math.min(360, Math.max(260, Math.round(windowWidth * 0.38)));
}

/** Remaining width available to the detail column in split layout. */
export function splitDetailPaneWidth(windowWidth: number): number {
  const mode = splitLayoutMode(windowWidth);
  if (mode === "threeColumn") {
    return Math.max(0, windowWidth - splitSidebarWidth(windowWidth) - splitListColumnWidth(windowWidth));
  }
  if (mode === "twoColumn") {
    return Math.max(0, windowWidth - splitListColumnWidth(windowWidth));
  }
  return Math.max(0, windowWidth);
}

export function isCompactLandscape(width: number, height: number): boolean {
  return width > height && height > 0 && height < COMPACT_LANDSCAPE_MAX_HEIGHT;
}

/**
 * User message bubble max width. Aligns with iOS `EventFeedView`:
 *   `sizeClass == .regular ? 500 : 260`
 * On narrower regular widths (e.g. a 640dp phone in landscape) it stays
 * proportional to the viewport so bubbles never crowd the opposite edge.
 */
export function userBubbleMaxWidth(windowWidth: number): number {
  if (!isRegularWidth(windowWidth)) return 260;
  return Math.min(500, Math.max(260, Math.floor(windowWidth * 0.72)));
}

/** Maximum scrollable height for the Android action sheet list. */
export function actionSheetMaxListHeight(windowHeight: number): number {
  if (windowHeight <= 0) return 420;
  return Math.min(420, Math.max(140, Math.floor(windowHeight * 0.55)));
}

/** Height of the sticky SessionPlansPanel (205pt normally, tighter in short landscape). */
export function plansPanelHeight(windowHeight: number): number {
  if (windowHeight > 0 && windowHeight < COMPACT_LANDSCAPE_MAX_HEIGHT) {
    return Math.min(205, Math.max(128, Math.floor(windowHeight * 0.38)));
  }
  return 205;
}

/** Maximum option-list height inside AcpQuestionCard so Submit/Skip stay visible. */
export function questionOptionsMaxHeight(windowHeight: number): number {
  if (windowHeight > 0 && windowHeight < COMPACT_LANDSCAPE_MAX_HEIGHT) {
    return Math.min(220, Math.max(96, Math.floor(windowHeight * 0.32)));
  }
  return 220;
}

/** Square viewfinder edge length for the QR scanner in DeviceLoginScreen. */
export function scannerFrameSize(windowWidth: number, windowHeight: number): number {
  if (isCompactLandscape(windowWidth, windowHeight)) {
    return Math.max(160, Math.min(260, windowHeight - 96, Math.floor(windowWidth * 0.42)));
  }
  return Math.max(200, Math.min(340, windowWidth - 48));
}

/** Splash aperture mark diameter, capped on short landscape viewports. */
export function splashMarkSize(preferredSize: number, windowHeight: number): number {
  if (windowHeight <= 0) return preferredSize;
  return Math.min(preferredSize, Math.max(120, Math.floor(windowHeight * 0.45)));
}

/** Voice level meter height (132pt normally, 88pt in compact landscape). */
export function voiceMeterHeight(windowWidth: number, windowHeight: number): number {
  return isCompactLandscape(windowWidth, windowHeight) ? 88 : 132;
}
