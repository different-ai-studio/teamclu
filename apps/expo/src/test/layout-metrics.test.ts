import { describe, expect, it } from "vitest";
import appConfig from "../../app.json";
import {
  MODAL_SUPPORTED_ORIENTATIONS,
  SPLIT_LAYOUT_MIN_WIDTH,
  THREE_COLUMN_MIN_WIDTH,
  actionSheetMaxListHeight,
  isCompactLandscape,
  isRegularWidth,
  plansPanelHeight,
  questionOptionsMaxHeight,
  scannerFrameSize,
  splashMarkSize,
  splitDetailPaneWidth,
  splitLayoutMode,
  splitListColumnWidth,
  splitSidebarWidth,
  userBubbleMaxWidth,
  voiceMeterHeight,
} from "../ui/layout-metrics";

describe("Expo orientation config", () => {
  it("allows auto-rotation on Android and iOS instead of locking portrait", () => {
    expect(appConfig.expo.orientation).toBe("default");
  });

  it("includes portrait and landscape orientations for native modals", () => {
    expect(MODAL_SUPPORTED_ORIENTATIONS).toContain("portrait");
    expect(MODAL_SUPPORTED_ORIENTATIONS).toContain("landscape");
    expect(MODAL_SUPPORTED_ORIENTATIONS).toContain("landscape-left");
    expect(MODAL_SUPPORTED_ORIENTATIONS).toContain("landscape-right");
  });
});

describe("responsive layout metrics (iOS alignment)", () => {
  it("detects regular width at 600dp and above", () => {
    expect(isRegularWidth(390)).toBe(false);
    expect(isRegularWidth(430)).toBe(false);
    expect(isRegularWidth(600)).toBe(true);
    expect(isRegularWidth(844)).toBe(true);
  });

  it("detects compact landscape phone viewports only", () => {
    // Portrait phone
    expect(isCompactLandscape(390, 844)).toBe(false);
    // Landscape phone
    expect(isCompactLandscape(844, 390)).toBe(true);
    expect(isCompactLandscape(740, 360)).toBe(true);
    // Landscape tablet has plenty of vertical height
    expect(isCompactLandscape(1024, 768)).toBe(false);
  });

  it("matches iOS EventFeedView bubble maxWidth (260 compact, up to 500 regular)", () => {
    expect(userBubbleMaxWidth(375)).toBe(260);
    expect(userBubbleMaxWidth(430)).toBe(260);
    // Narrow landscape phone scales proportionally without crowding
    expect(userBubbleMaxWidth(640)).toBe(460);
    // Standard landscape phone / tablet hits the iOS 500pt cap
    expect(userBubbleMaxWidth(844)).toBe(500);
    expect(userBubbleMaxWidth(1024)).toBe(500);
  });

  it("bounds action sheet list height so it never overflows landscape screens", () => {
    expect(actionSheetMaxListHeight(844)).toBe(420);
    expect(actionSheetMaxListHeight(390)).toBe(214);
    expect(actionSheetMaxListHeight(360)).toBe(198);
    expect(actionSheetMaxListHeight(200)).toBe(140);
  });

  it("shrinks sticky plans panel and question card options on short landscape viewports", () => {
    expect(plansPanelHeight(844)).toBe(205);
    expect(plansPanelHeight(390)).toBe(148);
    expect(plansPanelHeight(360)).toBe(136);

    expect(questionOptionsMaxHeight(844)).toBe(220);
    expect(questionOptionsMaxHeight(390)).toBe(124);
    expect(questionOptionsMaxHeight(360)).toBe(115);
  });

  it("sizes QR scanner viewfinder to fit inside compact landscape without clipping", () => {
    expect(scannerFrameSize(390, 844)).toBe(340);
    expect(scannerFrameSize(844, 390)).toBe(260);
    expect(scannerFrameSize(667, 360)).toBe(260);
    expect(scannerFrameSize(640, 320)).toBe(224);
  });

  it("caps splash aperture mark and voice meter height on short landscape viewports", () => {
    expect(splashMarkSize(240, 844)).toBe(240);
    expect(splashMarkSize(240, 390)).toBe(175);
    expect(splashMarkSize(240, 360)).toBe(162);

    expect(voiceMeterHeight(390, 844)).toBe(132);
    expect(voiceMeterHeight(844, 390)).toBe(88);
  });

  it("uses compact single-pane below 840dp (Material 3 Expanded), two-column 840–999dp, three-column 1000dp+", () => {
    expect(SPLIT_LAYOUT_MIN_WIDTH).toBe(840);
    expect(THREE_COLUMN_MIN_WIDTH).toBe(1000);
    expect(splitLayoutMode(390)).toBe("compact");
    expect(splitLayoutMode(674)).toBe("compact"); // 8.4" Android tablet portrait
    expect(splitLayoutMode(744)).toBe("compact"); // iPad mini portrait
    expect(splitLayoutMode(839)).toBe("compact");
    expect(splitLayoutMode(840)).toBe("twoColumn");
    expect(splitLayoutMode(999)).toBe("twoColumn");
    expect(splitLayoutMode(1000)).toBe("threeColumn");
    expect(splitLayoutMode(1128)).toBe("threeColumn"); // 8.4" Android tablet landscape
    expect(splitLayoutMode(1280)).toBe("threeColumn");
  });

  it("computes bounded column widths and remaining detail pane width", () => {
    // Compact widths use full viewport width for the active screen
    expect(splitDetailPaneWidth(674)).toBe(674);

    // Two-column split (840–999dp): list + detail fill the width cleanly
    expect(splitListColumnWidth(844)).toBe(321);
    expect(splitDetailPaneWidth(844)).toBe(523);
    expect(splitListColumnWidth(960)).toBe(360);
    expect(splitDetailPaneWidth(960)).toBe(600);

    // Three-column tablet: sidebar [200..280], list [300..400], detail gets the rest
    expect(splitSidebarWidth(1024)).toBe(215);
    expect(splitListColumnWidth(1024)).toBe(307);
    expect(splitDetailPaneWidth(1024)).toBe(502);

    expect(splitSidebarWidth(1280)).toBe(269);
    expect(splitListColumnWidth(1280)).toBe(384);
    expect(splitDetailPaneWidth(1280)).toBe(627);

    // Large desktop/tablet caps sidebar at 280 and list at 400
    expect(splitSidebarWidth(1600)).toBe(280);
    expect(splitListColumnWidth(1600)).toBe(400);
    expect(splitDetailPaneWidth(1600)).toBe(920);
  });
});
