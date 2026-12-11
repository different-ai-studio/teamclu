import { describe, expect, it } from "vitest";

import {
  avatarImageSource,
  avatarPixelSize,
  storageLocation,
} from "../ui/atoms/avatar-image-source";

const BASE = "https://api.example.test";
const AVATAR = "https://db.example.test/storage/v1/object/public/avatars/actor-1/avatar%20one.jpg";

describe("avatarPixelSize", () => {
  it("snaps to the shared steps", () => {
    expect(avatarPixelSize(20, 3)).toBe(64);
    expect(avatarPixelSize(40, 3)).toBe(128);
    expect(avatarPixelSize(46, 3)).toBe(192);
    expect(avatarPixelSize(72, 3)).toBe(256);
    expect(avatarPixelSize(400, 3)).toBe(512);
  });
});

describe("storageLocation", () => {
  it("splits a public object URL", () => {
    expect(storageLocation(AVATAR)).toEqual({ bucket: "avatars", path: "actor-1/avatar one.jpg" });
  });
  it("ignores other URLs", () => {
    expect(storageLocation("https://wework.qpic.cn/abc/0")).toBeNull();
    expect(storageLocation("not a url")).toBeNull();
  });
});

describe("avatarImageSource", () => {
  it("asks for a resized copy, cached by object and size", () => {
    const source = avatarImageSource({ url: AVATAR, pixels: 128, baseUrl: `${BASE}/`, token: "t" });
    expect(source?.uri).toBe(
      `${BASE}/v1/attachments/thumbnail?path=actor-1%2Favatar+one.jpg&bucket=avatars&width=128`,
    );
    expect(source?.cacheKey).toBe(`${AVATAR}@128`);
    expect(source?.headers).toEqual({ Authorization: "Bearer t" });
  });
  it("waits for the token rather than fetching the original", () => {
    expect(avatarImageSource({ url: AVATAR, pixels: 128, baseUrl: BASE, token: undefined })).toBeNull();
  });
  it("uses the object itself when signed out or not in storage", () => {
    expect(avatarImageSource({ url: AVATAR, pixels: 128, baseUrl: BASE, token: null })).toEqual({
      uri: AVATAR,
      cacheKey: AVATAR,
    });
    const other = "https://wework.qpic.cn/abc/0";
    expect(avatarImageSource({ url: other, pixels: 64, baseUrl: BASE, token: "t" })).toEqual({
      uri: other,
      cacheKey: other,
    });
  });
});
