import { beforeEach, describe, expect, it } from "vitest";
import {
  armFeedbackNudge,
  clearFeedbackNudge,
  peekFeedbackNudge,
  takeFeedbackNudge,
} from "../feedback-nudge";

describe("feedback-nudge", () => {
  beforeEach(() => {
    clearFeedbackNudge();
  });

  it("arms and takes once for the matching message", () => {
    armFeedbackNudge("msg-1");
    expect(peekFeedbackNudge()).toBe("msg-1");
    expect(takeFeedbackNudge("msg-1")).toBe(true);
    expect(takeFeedbackNudge("msg-1")).toBe(false);
    expect(peekFeedbackNudge()).toBeNull();
  });

  it("keeps only the latest armed message id", () => {
    armFeedbackNudge("msg-1");
    armFeedbackNudge("msg-2");
    expect(takeFeedbackNudge("msg-1")).toBe(false);
    expect(takeFeedbackNudge("msg-2")).toBe(true);
  });

  it("ignores blank ids", () => {
    armFeedbackNudge("   ");
    expect(peekFeedbackNudge()).toBeNull();
  });
});
