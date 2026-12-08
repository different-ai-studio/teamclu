import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  primeActorDisplayNames,
  useActorDisplayName,
} from "@/hooks/use-actor-display-name";

const { mockGetActorDirectoryEntry } = vi.hoisted(() => ({
  mockGetActorDirectoryEntry: vi.fn(async () => null as null | { display_name: string }),
}));

vi.mock("@/lib/backend", () => ({
  getBackend: () => ({
    actors: {
      getActorDirectoryEntry: (...args: unknown[]) => mockGetActorDirectoryEntry(...args),
    },
  }),
}));

vi.mock("@/lib/utils", () => ({
  isTauri: () => false,
}));

vi.mock("@/lib/cache/local-cache", () => ({
  loadActorsByIds: vi.fn(async () => []),
  upsertActorsBatch: vi.fn(async () => undefined),
}));

vi.mock("@/stores/runtime-state-store", () => ({
  useRuntimeStateStore: () => ({}),
}));

describe("primeActorDisplayNames", () => {
  beforeEach(() => {
    mockGetActorDirectoryEntry.mockResolvedValue(null);
  });

  it("lets a mounted hook show a roster-primed name without directory access", async () => {
    const actorId = "c1dca0af-1111-2222-3333-444444444444";
    const { result } = renderHook(() => useActorDisplayName(actorId));

    await waitFor(() => {
      expect(result.current).toBe("c1dca0af");
    });

    act(() => {
      primeActorDisplayNames([{ id: actorId, name: "MACMINI" }]);
    });

    expect(result.current).toBe("MACMINI");
  });
});
