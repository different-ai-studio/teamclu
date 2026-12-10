import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Image: "Image",
  Platform: { OS: "ios", select: (values: Record<string, unknown>) => values.ios ?? values.default },
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  Text: "Text",
  View: "View",
}));
vi.mock("../ui/atoms/StatusDot", () => ({ StatusDot: "StatusDot" }));
vi.mock("expo-image", () => ({ Image: "Image" }));

const { faceGlyph, sessionAvatarFaces, unreadMarker } = await import(
  "../features/sessions/components/SessionAvatar"
);

describe("unreadMarker", () => {
  it("shows the count from 1 to 99 and a dot past it", () => {
    expect(unreadMarker(true, 1)).toEqual({ kind: "count", count: 1 });
    expect(unreadMarker(true, 99)).toEqual({ kind: "count", count: 99 });
    expect(unreadMarker(true, 100)).toEqual({ kind: "dot" });
  });

  it("falls back to a dot when unread with no count", () => {
    expect(unreadMarker(true, 0)).toEqual({ kind: "dot" });
    expect(unreadMarker(false, 0)).toEqual({ kind: "none" });
  });
});

describe("sessionAvatarFaces", () => {
  const actorsById = new Map([
    ["agent-1", { displayName: "Build Bot", isAgent: true }],
    ["me", { displayName: "Matt Chow", isAgent: false }],
  ]);

  it("leads with the primary agent and leaves the current user out", () => {
    const faces = sessionAvatarFaces({
      primaryAgentId: "agent-1",
      createdBy: "me",
      participantActorIds: ["me", "agent-1", "bob"],
      currentActorId: "me",
      actorsById,
    });
    expect(faces.map((face) => face.actorId)).toEqual(["agent-1", "bob"]);
    expect(faces[0]).toMatchObject({ displayName: "Build Bot", isAgent: true });
  });

  it("shows the current user when nobody else is known", () => {
    const faces = sessionAvatarFaces({
      createdBy: "me",
      participantActorIds: [],
      currentActorId: "me",
      actorsById,
    });
    expect(faces).toHaveLength(1);
    expect(faces[0]).toMatchObject({ actorId: "me", isCurrentUser: true });
  });

  it("caps at four tiles", () => {
    const faces = sessionAvatarFaces({
      participantActorIds: ["a", "b", "c", "d", "e"],
    });
    expect(faces).toHaveLength(4);
  });
});

describe("faceGlyph", () => {
  it("takes initials of up to two words", () => {
    expect(
      faceGlyph({ actorId: "x", displayName: "build bot", isAgent: true, isCurrentUser: false }),
    ).toBe("BB");
    expect(
      faceGlyph({ actorId: "x", displayName: "", isAgent: true, isCurrentUser: false }),
    ).toBe("AG");
  });
});
