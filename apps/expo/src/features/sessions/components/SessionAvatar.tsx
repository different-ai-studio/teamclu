import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Easing, StyleSheet, Text, View } from "react-native";
import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";

import { StatusDot } from "../../../ui/atoms/StatusDot";
import { colors, hai } from "../../../ui/theme";
import { t } from "../../../lib/i18n";
import type { SessionLiveActivity } from "../live-activity";

/**
 * The leading avatar of a session row, after Telegram's chat list. Port of
 * iOS `SessionAvatar` (`SessionList/SessionAvatar.swift`): a circle for a
 * one-to-one session, a rounded square tiled with up to four faces for a
 * group, the unread count on the top-right corner and the live-activity dot
 * on the bottom-right.
 */

export type SessionAvatarFace = {
  actorId: string;
  displayName: string;
  isAgent: boolean;
  isCurrentUser: boolean;
  avatarUrl?: string | null;
};

/** What a row knows about an actor, from the team directory. */
export type SessionAvatarActor = {
  displayName: string;
  isAgent: boolean;
  avatarUrl?: string | null;
};

export type UnreadMarker = { kind: "none" } | { kind: "dot" } | { kind: "count"; count: number };

export const SESSION_AVATAR_SIZE = 46;
export const SESSION_AVATAR_MAX_TILES = 4;
const GROUP_CORNER = 10;
const TILE_GAP = 1.5;
const MAX_SHOWN_COUNT = 99;

/**
 * The count while it is 1–99, a dot past that (the server caps at 100, so
 * 100 means "at least 100"), and a dot when unread with no count. Mirrors iOS
 * `UnreadMarker`.
 */
export function unreadMarker(hasUnread: boolean, count: number): UnreadMarker {
  if (count > MAX_SHOWN_COUNT) return { kind: "dot" };
  if (count > 0) return { kind: "count", count };
  return hasUnread ? { kind: "dot" } : { kind: "none" };
}

/**
 * The faces a row draws: the other side first (primary agent, creator, then
 * participants), the current user left out unless nobody else is known.
 */
export function sessionAvatarFaces(input: {
  primaryAgentId?: string | null;
  createdBy?: string | null;
  participantActorIds: readonly string[];
  currentActorId?: string | null;
  actorsById?: ReadonlyMap<string, SessionAvatarActor>;
}): SessionAvatarFace[] {
  const ids: string[] = [];
  const add = (id: string | null | undefined) => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  add(input.primaryAgentId);
  add(input.createdBy);
  input.participantActorIds.forEach(add);
  const me = input.currentActorId ?? null;
  let others = me ? ids.filter((id) => id !== me) : ids;
  if (others.length === 0 && me) others = [me];
  return others.slice(0, SESSION_AVATAR_MAX_TILES).map((actorId) => {
    const actor = input.actorsById?.get(actorId);
    return {
      actorId,
      displayName: actor?.displayName ?? "",
      isAgent: actor?.isAgent ?? false,
      isCurrentUser: actorId === me,
      avatarUrl: actor?.avatarUrl ?? null,
    };
  });
}

export function faceGlyph(face: SessionAvatarFace): string {
  const name = face.displayName.trim();
  const parts = name.split(/[\s·\-_]+/).filter(Boolean).slice(0, 2);
  const joined = parts.map((part) => part.charAt(0)).join("").toUpperCase();
  if (joined) return joined;
  if (name) return name.slice(0, 2).toUpperCase();
  return face.isAgent ? "AG" : "·";
}

function faceColors(face: SessionAvatarFace): { bg: string; fg: string } {
  if (face.isCurrentUser) return { bg: hai.cinnabar, fg: "#FFFFFF" };
  if (face.isAgent) return { bg: hai.pebble, fg: hai.basalt };
  // A soft tint with ink of the same hue, by the same hash as iOS, so a person
  // keeps their colour across screens and clients. Dark grey faces read heavy
  // against the paper bubbles.
  let hash = 0;
  for (const ch of face.actorId) hash += ch.codePointAt(0) ?? 0;
  return PERSON_PALETTE[Math.abs(hash) % PERSON_PALETTE.length] ?? PERSON_PALETTE[0]!;
}

/** Muted sage, clay, sand, blue-grey and plum, as iOS `personPalette`. */
const PERSON_PALETTE = [
  { bg: "#DDE5D6", fg: "#4E6A40" },
  { bg: "#EEDCD2", fg: "#9A553F" },
  { bg: "#ECE3CC", fg: "#7A6534" },
  { bg: "#DAE1E6", fg: "#4A5E6E" },
  { bg: "#E6DAE1", fg: "#74526A" },
] as const;

function Tile({ face, fontSize }: { face: SessionAvatarFace; fontSize: number }) {
  const { bg, fg } = faceColors(face);
  return (
    <View style={[styles.tile, { backgroundColor: bg }]}>
      {face.avatarUrl ? (
        <Image
          cachePolicy="memory-disk"
          recyclingKey={face.avatarUrl}
          source={{ uri: face.avatarUrl }}
          style={StyleSheet.absoluteFill}
          transition={150}
        />
      ) : (
        <Text
          adjustsFontSizeToFit
          numberOfLines={1}
          style={[styles.glyph, { color: fg, fontSize }]}
        >
          {faceGlyph(face)}
        </Text>
      )}
    </View>
  );
}

function Mosaic({ faces }: { faces: SessionAvatarFace[] }) {
  const [a, b, c, d] = faces;
  if (!a) return <View style={[styles.tile, { backgroundColor: hai.pebble }]} />;
  if (!b) return <Tile face={a} fontSize={16} />;
  if (!c) {
    return (
      <View style={styles.mosaicRow}>
        <Tile face={a} fontSize={12} />
        <Tile face={b} fontSize={12} />
      </View>
    );
  }
  if (!d) {
    return (
      <View style={styles.mosaicRow}>
        <Tile face={a} fontSize={12} />
        <View style={styles.mosaicColumn}>
          <Tile face={b} fontSize={9} />
          <Tile face={c} fontSize={9} />
        </View>
      </View>
    );
  }
  return (
    <View style={styles.mosaicColumn}>
      <View style={styles.mosaicRow}>
        <Tile face={a} fontSize={9} />
        <Tile face={b} fontSize={9} />
      </View>
      <View style={styles.mosaicRow}>
        <Tile face={c} fontSize={9} />
        <Tile face={d} fontSize={9} />
      </View>
    </View>
  );
}

const RING_WIDTH = 2;
const RING_GAP = 1.5;
const RING_OUTSET = RING_WIDTH + RING_GAP;
const RING_PERIOD_MS = 1600;

function useReduceMotion(): boolean {
  const [reduceMotion, setReduceMotion] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => {
      if (!cancelled) setReduceMotion(enabled);
    });
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduceMotion);
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, []);
  return reduceMotion;
}

/**
 * A sage comet circling the face while an agent is mid-turn, in the face's
 * own shape, as iOS `AvatarRunningRing`. React Native has no angular
 * gradient, so a faint track is clipped to the ring's shape, a gradient
 * square spins inside it, and a list-coloured cover leaves only the 2pt
 * border showing.
 */
function RunningRing({ size, radius }: { size: number; radius: number }) {
  const reduceMotion = useReduceMotion();
  const turn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduceMotion) {
      turn.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.timing(turn, {
        duration: RING_PERIOD_MS,
        easing: Easing.linear,
        toValue: 1,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [reduceMotion, turn]);

  const outer = size + RING_OUTSET * 2;
  const sweep = outer * 1.2;
  const rotate = turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  return (
    <View
      accessibilityLabel={t("Agent working")}
      pointerEvents="none"
      style={[
        styles.ring,
        {
          borderRadius: radius + RING_OUTSET,
          height: outer,
          left: -RING_OUTSET,
          top: -RING_OUTSET,
          width: outer,
        },
      ]}
    >
      <Animated.View
        style={{
          height: sweep,
          left: (outer - sweep) / 2,
          position: "absolute",
          top: (outer - sweep) / 2,
          transform: [{ rotate }],
          width: sweep,
        }}
      >
        {/* The head sits in the top-right quarter, fading back toward 12 o'clock. */}
        <LinearGradient
          colors={[`${hai.sage}00`, hai.sage, hai.sage]}
          end={{ x: 1, y: 1 }}
          locations={[0, 0.55, 1]}
          start={{ x: 0, y: 0 }}
          style={styles.ringHead}
        />
      </Animated.View>
      <View
        style={{
          backgroundColor: colors.mist,
          borderRadius: radius + RING_GAP,
          height: outer - RING_WIDTH * 2,
          left: RING_WIDTH,
          position: "absolute",
          top: RING_WIDTH,
          width: outer - RING_WIDTH * 2,
        }}
      />
    </View>
  );
}

export function SessionAvatar({
  faces,
  isGroup,
  unread,
  activity,
  size = SESSION_AVATAR_SIZE,
  squareAgents = false,
}: {
  faces: SessionAvatarFace[];
  isGroup: boolean;
  unread: UnreadMarker;
  activity: SessionLiveActivity;
  /** Drawn size; the chat feed uses a smaller face than the session list. */
  size?: number;
  /**
   * The chat feed draws an agent as a rounded square and a person as a
   * circle. Off in the session list, where the rounded square means "group".
   */
  squareAgents?: boolean;
}) {
  const squareFace = squareAgents && !isGroup && faces[0]?.isAgent === true;
  const shown = faces.slice(0, SESSION_AVATAR_MAX_TILES);
  const sized = size === SESSION_AVATAR_SIZE ? null : { height: size, width: size };
  const faceRadius = isGroup ? GROUP_CORNER : squareFace ? Math.round(size * 0.28) : size / 2;
  return (
    <View style={[styles.box, sized]}>
      {activity === "running" ? <RunningRing radius={faceRadius} size={size} /> : null}
      <View
        style={[
          styles.face,
          isGroup ? styles.faceGroup : styles.faceCircle,
          sized,
          sized && !isGroup ? { borderRadius: size / 2 } : null,
          squareFace ? { borderRadius: Math.round(size * 0.28) } : null,
        ]}
      >
        {isGroup ? (
          <Mosaic faces={shown} />
        ) : shown[0] ? (
          <Tile face={shown[0]} fontSize={size < 40 ? 13 : 16} />
        ) : (
          <View style={[styles.tile, { backgroundColor: hai.pebble }]} />
        )}
      </View>

      {unread.kind === "count" ? (
        <View accessibilityLabel={`${unread.count} unread`} style={styles.countBadge}>
          <Text style={styles.countText}>{unread.count}</Text>
        </View>
      ) : unread.kind === "dot" ? (
        <View accessibilityLabel="Unread" style={styles.unreadDot} />
      ) : null}

      {activity === "needsAttention" ? (
        <View accessibilityLabel={t("Waiting for you")} style={styles.activityRing}>
          <StatusDot breathing color={hai.cinnabar} size={10} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  activityRing: {
    backgroundColor: colors.mist,
    borderRadius: 999,
    bottom: -1,
    padding: 2,
    position: "absolute",
    right: -1,
  },
  box: {
    height: SESSION_AVATAR_SIZE,
    width: SESSION_AVATAR_SIZE,
  },
  countBadge: {
    alignItems: "center",
    backgroundColor: hai.cinnabar,
    borderColor: colors.mist,
    borderRadius: 999,
    borderWidth: 2,
    justifyContent: "center",
    minHeight: 21,
    minWidth: 21,
    paddingHorizontal: 5,
    position: "absolute",
    right: -6,
    top: -4,
  },
  countText: {
    color: "#FFFFFF",
    fontSize: 11,
    fontVariant: ["tabular-nums"],
    fontWeight: "600",
    lineHeight: 13,
  },
  face: {
    backgroundColor: colors.mist,
    height: SESSION_AVATAR_SIZE,
    overflow: "hidden",
    width: SESSION_AVATAR_SIZE,
  },
  faceCircle: {
    borderRadius: SESSION_AVATAR_SIZE / 2,
  },
  faceGroup: {
    borderRadius: GROUP_CORNER,
  },
  glyph: {
    fontWeight: "600",
    letterSpacing: -0.3,
    paddingHorizontal: 2,
  },
  mosaicColumn: {
    flex: 1,
    gap: TILE_GAP,
  },
  mosaicRow: {
    flex: 1,
    flexDirection: "row",
    gap: TILE_GAP,
  },
  ring: {
    backgroundColor: `${hai.sage}2E`,
    overflow: "hidden",
    position: "absolute",
  },
  ringHead: {
    height: "50%",
    left: "50%",
    position: "absolute",
    top: 0,
    width: "50%",
  },
  tile: {
    alignItems: "center",
    flex: 1,
    justifyContent: "center",
    overflow: "hidden",
  },
  unreadDot: {
    backgroundColor: hai.cinnabar,
    borderColor: colors.mist,
    borderRadius: 999,
    borderWidth: 2,
    height: 13,
    position: "absolute",
    right: -2,
    top: -2,
    width: 13,
  },
});
