import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/lib/utils", () => ({ isTauri: () => true }));
vi.mock("@/lib/fs-scope", () => ({ allowFsScopeDirs: async () => {} }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { useWorkspaceStore, type FileNode } from "../workspace";

/** Commands held back until the test answers them, by `command:path`. */
let held: Map<string, (value: unknown) => void>;
let holding: Set<string>;
let watched: Set<string>;

const listing = (folder: string): FileNode[] => [
  { name: "f.txt", path: `${folder}/f.txt`, type: "file" },
];
const release = (key: string) => held.get(key)!(undefined);
const heldBack = (key: string) => vi.waitFor(() => expect(held.has(key)).toBe(true));
const store = () => useWorkspaceStore.getState();
const shown = () => store().fileTree.map((n) => n.path);

describe("switching the shown folder", () => {
  beforeEach(async () => {
    held = new Map();
    holding = new Set();
    watched = new Set();
    invoke.mockReset().mockImplementation(async (cmd: string, args?: { path?: string }) => {
      const path = args?.path ?? "";
      const key = `${cmd}:${path}`;
      if (holding.has(key)) await new Promise((resolve) => held.set(key, resolve));
      if (cmd === "read_workspace_directory") return listing(path);
      if (cmd === "watch_directory") watched.add(path);
      if (cmd === "unwatch_directory") watched.delete(path);
      return true;
    });
    await store().clearWorkspaceView();
    useWorkspaceStore.setState({ externalTrees: {}, fileTree: [], isLoadingWorkspace: false });
  });

  it("a slow listing of the previous folder does not replace the current one", async () => {
    holding.add("read_workspace_directory:/A");
    const first = store().setWorkspace("/A");
    await heldBack("read_workspace_directory:/A");
    await store().setWorkspace("/B");
    release("read_workspace_directory:/A");
    await first;

    expect(store().workspacePath).toBe("/B");
    expect(shown()).toEqual(["/B/f.txt"]);
    expect([...watched]).toEqual(["/B"]);
    expect(store().isLoadingWorkspace).toBe(false);
  });

  it("a folder left while its watch was starting is not left watched", async () => {
    holding.add("watch_directory:/A");
    const first = store().setWorkspace("/A");
    await heldBack("watch_directory:/A");
    await store().setWorkspace("/B");
    release("watch_directory:/A");
    await first;

    expect([...watched]).toEqual(["/B"]);
  });

  it("closing the folder drops a listing still on its way", async () => {
    holding.add("read_workspace_directory:/A");
    const opening = store().setWorkspace("/A");
    await heldBack("read_workspace_directory:/A");
    await store().clearWorkspaceView();
    release("read_workspace_directory:/A");
    await opening;

    expect(store().workspacePath).toBeNull();
    expect(shown()).toEqual([]);
    expect([...watched]).toEqual([]);
    expect(store().isLoadingWorkspace).toBe(false);
  });

  it("the last of several switches made at once wins", async () => {
    await Promise.all([store().setWorkspace("/A"), store().setWorkspace("/B"), store().setWorkspace("/C")]);

    expect(store().workspacePath).toBe("/C");
    expect(shown()).toEqual(["/C/f.txt"]);
    expect([...watched]).toEqual(["/C"]);
  });

  it("coming back to a folder leaves it listed and watched", async () => {
    await store().setWorkspace("/A");
    await store().setWorkspace("/B");
    await store().setWorkspace("/A");

    expect(shown()).toEqual(["/A/f.txt"]);
    expect([...watched]).toEqual(["/A"]);
  });
});
