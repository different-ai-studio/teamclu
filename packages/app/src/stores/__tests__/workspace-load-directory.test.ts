import { beforeEach, describe, expect, it, vi } from "vitest";

const mockReadDir = vi.fn();
const mockStat = vi.fn();
const mockInvoke = vi.fn();

vi.mock("@/lib/utils", () => ({
  isTauri: () => true,
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  readDir: (...args: unknown[]) => mockReadDir(...args),
  stat: (...args: unknown[]) => mockStat(...args),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

import { useWorkspaceStore } from "../workspace";

describe("workspace loadDirectory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInvoke.mockResolvedValue([]);
    useWorkspaceStore.setState({
      workspacePath: "/workspace",
      fileTree: [],
      directoryLoadErrors: {},
      expandedPaths: new Set<string>(),
      loadingPaths: new Set<string>(),
    });
  });

  it("treats symlinked directories as directories", async () => {
    mockInvoke.mockResolvedValue([
      {
        name: "linked-dir",
        path: "/workspace/linked-dir",
        type: "directory",
      },
    ]);

    const result = await useWorkspaceStore.getState().loadDirectory(".");

    expect(mockInvoke).toHaveBeenCalledWith("read_workspace_directory", {
      workspacePath: "/workspace",
      path: "/workspace",
    });
    expect(result).toEqual([
      {
        name: "linked-dir",
        path: "/workspace/linked-dir",
        type: "directory",
      },
    ]);
  });

  it("keeps symlinked files as files", async () => {
    mockInvoke.mockResolvedValue([
      {
        name: "linked-file.ts",
        path: "/workspace/linked-file.ts",
        type: "file",
      },
    ]);

    const result = await useWorkspaceStore.getState().loadDirectory(".");

    expect(mockInvoke).toHaveBeenCalledWith("read_workspace_directory", {
      workspacePath: "/workspace",
      path: "/workspace",
    });
    expect(result).toEqual([
      {
        name: "linked-file.ts",
        path: "/workspace/linked-file.ts",
        type: "file",
      },
    ]);
  });

  it("treats directory entries from the workspace reader as directories", async () => {
    mockInvoke.mockResolvedValue([
      {
        name: "skills",
        path: "/workspace/skills",
        type: "directory",
      },
    ]);

    const result = await useWorkspaceStore.getState().loadDirectory(".");

    expect(mockInvoke).toHaveBeenCalledWith("read_workspace_directory", {
      workspacePath: "/workspace",
      path: "/workspace",
    });
    expect(result).toEqual([
      {
        name: "skills",
        path: "/workspace/skills",
        type: "directory",
      },
    ]);
  });

  it("treats file entries from the workspace reader as files", async () => {
    mockInvoke.mockResolvedValue([
      {
        name: "linked-file.md",
        path: "/workspace/linked-file.md",
        type: "file",
      },
    ]);

    const result = await useWorkspaceStore.getState().loadDirectory(".");

    expect(mockInvoke).toHaveBeenCalledWith("read_workspace_directory", {
      workspacePath: "/workspace",
      path: "/workspace",
    });
    expect(result).toEqual([
      {
        name: "linked-file.md",
        path: "/workspace/linked-file.md",
        type: "file",
      },
    ]);
  });

  it("lists a symlink directory through the workspace reader when fs scope would reject the target", async () => {
    mockInvoke.mockResolvedValue([
      {
        name: "README.md",
        path: "/workspace/ac360-link/README.md",
        type: "file",
      },
    ]);

    const result = await useWorkspaceStore.getState().loadDirectory("/workspace/ac360-link");

    expect(mockReadDir).not.toHaveBeenCalled();
    expect(mockStat).not.toHaveBeenCalled();
    expect(mockInvoke).toHaveBeenCalledWith("read_workspace_directory", {
      workspacePath: "/workspace",
      path: "/workspace/ac360-link",
    });
    expect(result).toEqual([
      {
        name: "README.md",
        path: "/workspace/ac360-link/README.md",
        type: "file",
      },
    ]);
  });

  // #2154: a failed listing used to come back as `[]` with nothing else, so the
  // file panel showed "No files found" for a workspace full of files.
  it("records a failed listing so it can be told apart from an empty directory", async () => {
    mockInvoke.mockRejectedValueOnce("Failed to read directory '/workspace': denied");

    const result = await useWorkspaceStore.getState().loadDirectory(".");

    expect(result).toEqual([]);
    expect(useWorkspaceStore.getState().directoryLoadErrors).toEqual({
      "/workspace": "Failed to read directory '/workspace': denied",
    });
  });

  it("clears the recorded error once the directory lists again", async () => {
    mockInvoke.mockRejectedValueOnce("boom");
    await useWorkspaceStore.getState().loadDirectory("/workspace/");
    expect(useWorkspaceStore.getState().directoryLoadErrors).toHaveProperty(["/workspace"]);

    mockInvoke.mockResolvedValueOnce([]);
    await useWorkspaceStore.getState().loadDirectory(".");

    expect(useWorkspaceStore.getState().directoryLoadErrors).toEqual({});
  });

  it("does not record an error for a directory that is genuinely empty", async () => {
    mockInvoke.mockResolvedValueOnce([]);

    await useWorkspaceStore.getState().loadDirectory(".");

    expect(useWorkspaceStore.getState().directoryLoadErrors).toEqual({});
  });
});
