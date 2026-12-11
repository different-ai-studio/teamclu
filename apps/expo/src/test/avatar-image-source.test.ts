import { describe, expect, it } from "vitest";

import {
  avatarImageSources,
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

describe("avatarImageSources", () => {
  it("tries the resized copy, then the object through the API, then the URL", () => {
    const sources = avatarImageSources({ url: AVATAR, pixels: 128, baseUrl: `${BASE}/`, token: "t" });
    expect(sources.map((s) => s.uri)).toEqual([
      `${BASE}/v1/attachments/thumbnail?path=actor-1%2Favatar+one.jpg&bucket=avatars&width=128`,
      `${BASE}/v1/attachments/actor-1%2Favatar%20one.jpg?bucket=avatars`,
      AVATAR,
    ]);
    expect(sources.map((s) => s.cacheKey)).toEqual([`${AVATAR}@128`, `${AVATAR}@original`, AVATAR]);
    expect(sources[0].headers).toEqual({ Authorization: "Bearer t" });
    expect(sources[1].headers).toEqual({ Authorization: "Bearer t" });
  });
  it("waits for the token rather than fetching anything", () => {
    expect(avatarImageSources({ url: AVATAR, pixels: 128, baseUrl: BASE, token: undefined })).toEqual([]);
  });
  it("uses the URL as it is when signed out or not in storage", () => {
    expect(avatarImageSources({ url: AVATAR, pixels: 128, baseUrl: BASE, token: null })).toEqual([
      { uri: AVATAR, cacheKey: AVATAR },
    ]);
    const other = "https://wework.qpic.cn/abc/0";
    expect(avatarImageSources({ url: other, pixels: 64, baseUrl: BASE, token: "t" })).toEqual([
      { uri: other, cacheKey: other },
    ]);
  });
});
