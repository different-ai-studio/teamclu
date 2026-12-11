import { describe, expect, it } from "vitest";

import { fitWithin } from "../features/sessions/image-fit";

describe("fitWithin", () => {
  it("caps the longer edge of a landscape photo", () => {
    expect(fitWithin(4032, 3024)).toEqual({ width: 1600 });
  });

  it("caps the longer edge of a portrait photo", () => {
    expect(fitWithin(3024, 4032)).toEqual({ height: 1600 });
  });

  it("leaves a photo that already fits alone", () => {
    expect(fitWithin(1200, 800)).toBeNull();
    expect(fitWithin(1600, 1600)).toBeNull();
  });

  it("does nothing when the size is unknown", () => {
    expect(fitWithin(undefined, 3000)).toBeNull();
    expect(fitWithin(0, 0)).toBeNull();
  });
});
