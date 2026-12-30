import { describe, expect, it } from "vitest";
import {
  mayHaveExpoDynamicUI,
  parseExpoDynamicUISegments,
  summarizeSpecForMobile,
} from "../features/sessions/dynamic-ui-parse";

describe("Expo dynamic UI segment parser (#2817)", () => {
  it("fast-paths plain markdown without UI blocks", () => {
    expect(mayHaveExpoDynamicUI("普通消息")).toBe(false);
    expect(parseExpoDynamicUISegments("普通消息")).toEqual([{ kind: "text", content: "普通消息" }]);
  });

  it("splits mixed markdown and ```ui json-render spec", () => {
    const msg = [
      "客户概况：",
      "```ui",
      JSON.stringify({
        root: "c",
        elements: {
          c: { type: "Card", props: { title: "华东科技", summary: "A级客户" }, children: ["m"] },
          m: { type: "MetricCard", props: { label: "待回款", value: 128000 } },
        },
      }),
      "```",
      "点击可跟进。",
    ].join("\n");

    const segs = parseExpoDynamicUISegments(msg);
    expect(segs).toHaveLength(3);
    expect(segs[0].kind).toBe("text");
    expect(segs[1].kind).toBe("ui");
    if (segs[1].kind === "ui") {
      expect(segs[1].spec?.root).toBe("c");
      expect(summarizeSpecForMobile(segs[1].spec)).toContain("A级客户");
    }
    expect(segs[2].kind).toBe("text");
  });

  it("parses team template invocations cleanly", () => {
    const msg = '```ui\n{"template":"crm/customer-detail","state":{"customerName":"华东科技"},"summary":"华东科技（A级）"}\n```';
    const segs = parseExpoDynamicUISegments(msg);
    expect(segs).toHaveLength(1);
    expect(segs[0].kind).toBe("ui");
    if (segs[0].kind === "ui") {
      expect(segs[0].templateRef?.template).toBe("crm/customer-detail");
      expect(segs[0].summary).toBe("华东科技（A级）");
    }
  });
});
