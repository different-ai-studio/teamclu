import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockReadTextFile, mockInvoke } = vi.hoisted(() => ({
  mockReadTextFile: vi.fn(),
  mockInvoke: vi.fn(),
}));

vi.mock("@/lib/utils", () => ({
  isTauri: () => true,
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  readTextFile: (...args: unknown[]) => mockReadTextFile(...args),
  readFile: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
}));

import { useWorkspaceStore } from "../workspace";

describe("workspace selectFile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkspaceStore.setState({
      workspacePath: "/workspace",
      selectedFile: null,
      selectedFiles: [],
      lastSelectedFile: null,
      isLoadingFile: false,
      fileContent: null,
      fileIsBinary: false,
      targetLine: null,
      targetHeading: null,
    });
  });

  it("loads text content through backend workspace reader when fs scope rejects a symlink target", async () => {
    mockReadTextFile.mockRejectedValue(
      new Error(
        "forbidden path: /Users/weigan.huang/ws/ac360-team, maybe it is not allowed on the scope for `allow-read-text-file` permission in your capability file",
      ),
    );
    mockInvoke.mockResolvedValue("linked file content");

    await useWorkspaceStore.getState().selectFile("/workspace/ac360-link/README.md");

    expect(mockInvoke).toHaveBeenCalledWith("read_workspace_text_file", {
      workspacePath: "/workspace",
      path: "/workspace/ac360-link/README.md",
    });
    expect(useWorkspaceStore.getState().fileContent).toBe("linked file content");
    expect(useWorkspaceStore.getState().isLoadingFile).toBe(false);
  });

  it("does not read a directory path as a text file", async () => {
    mockInvoke.mockImplementation((command: string) => {
      if (command === "read_workspace_directory") return Promise.resolve([]);
      return Promise.resolve("should not read");
    });
    useWorkspaceStore.setState({
      fileTree: [
        {
          name: "teamclu-team",
          path: "/workspace/teamclu-team",
          type: "directory",
        },
      ],
    });

    await useWorkspaceStore.getState().selectFile("/workspace/teamclu-team");

    expect(mockInvoke).not.toHaveBeenCalledWith("read_workspace_text_file", expect.anything());
    expect(useWorkspaceStore.getState().selectedFile).toBeNull();
    expect(useWorkspaceStore.getState().fileContent).toBeNull();
    expect(useWorkspaceStore.getState().isLoadingFile).toBe(false);
    expect(useWorkspaceStore.getState().expandedPaths.has("/workspace/teamclu-team")).toBe(true);
  });

  // 资料库 browses the team sync root, which is outside the workspace. A PDF
  // there is granted to the asset protocol against that root, and the viewer
  // opens the resulting asset URL.
  it("hands a documents-library PDF to the viewer as an asset URL from its own root", async () => {
    const syncRoot = "/Users/x/.amuxd/teams/team-1/shared/team-sync";
    const file = `${syncRoot}/documents/合同.pdf`;
    useWorkspaceStore.setState({
      workspacePath: "/workspace",
      externalTrees: { [syncRoot]: [] },
    });
    mockInvoke.mockResolvedValue("/real/合同.pdf");

    await useWorkspaceStore.getState().selectFile(file);

    expect(mockInvoke).toHaveBeenCalledWith("allow_workspace_preview_file", {
      workspacePath: syncRoot,
      path: file,
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "read_workspace_text_file",
      expect.anything(),
    );
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "read_workspace_binary_file",
      expect.anything(),
    );
    expect(useWorkspaceStore.getState().fileContent).toMatch(
      /^asset:\/\/localhost\//,
    );
    expect(useWorkspaceStore.getState().isLoadingFile).toBe(false);
  });

  it("keeps a failed PDF grant as a reader error instead of opening it as text", async () => {
    mockInvoke.mockRejectedValue(
      new Error("File '/workspace/big.pdf' is too large to open (300 bytes; limit is 10 bytes)"),
    );

    await useWorkspaceStore.getState().selectFile("/workspace/big.pdf");

    expect(mockInvoke).toHaveBeenCalledWith("allow_workspace_preview_file", {
      workspacePath: "/workspace",
      path: "/workspace/big.pdf",
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "read_workspace_text_file",
      expect.anything(),
    );
    expect(useWorkspaceStore.getState().fileContent).toContain("too large to open");
    expect(useWorkspaceStore.getState().isLoadingFile).toBe(false);
  });

  it("hands a PDF to the viewer as an asset URL for that one granted file", async () => {
    mockInvoke.mockResolvedValue("/real/docs/report.pdf");

    await useWorkspaceStore.getState().selectFile("/workspace/docs/report.pdf");

    expect(mockInvoke).toHaveBeenCalledWith("allow_workspace_preview_file", {
      workspacePath: "/workspace",
      path: "/workspace/docs/report.pdf",
    });
    expect(mockInvoke).not.toHaveBeenCalledWith("read_workspace_binary_file", expect.anything());
    expect(useWorkspaceStore.getState().fileContent).toMatch(
      /^asset:\/\/localhost\/%2Freal%2Fdocs%2Freport\.pdf\?v=\d+$/,
    );
  });

  it("hands a PPTX to the viewer as an asset URL for that one granted file", async () => {
    mockInvoke.mockResolvedValue("/real/docs/deck.pptx");

    await useWorkspaceStore.getState().selectFile("/workspace/docs/deck.pptx");

    expect(mockInvoke).toHaveBeenCalledWith("allow_workspace_preview_file", {
      workspacePath: "/workspace",
      path: "/workspace/docs/deck.pptx",
    });
    expect(useWorkspaceStore.getState().fileContent).toMatch(
      /^asset:\/\/localhost\/%2Freal%2Fdocs%2Fdeck\.pptx\?v=\d+$/,
    );
  });

  it("reads nothing for a Quick Look format", async () => {
    await useWorkspaceStore.getState().selectFile("/workspace/deck.key");

    expect(mockInvoke).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().fileContent).toBe("");
    expect(useWorkspaceStore.getState().isLoadingFile).toBe(false);
  });

  it("flags a file that is not text instead of showing the read error as content", async () => {
    mockInvoke.mockRejectedValue("BINARY_FILE: '/workspace/photo.raw' is a binary file");

    await useWorkspaceStore.getState().selectFile("/workspace/photo.raw");

    const state = useWorkspaceStore.getState();
    expect(state.fileIsBinary).toBe(true);
    expect(state.fileContent).toBe("");
    expect(state.isLoadingFile).toBe(false);
  });

  it("a slower earlier load does not overwrite the file opened after it", async () => {
    let releaseFirst: (value: string) => void = () => {};
    mockInvoke.mockImplementation((_command: string, args: { path: string }) =>
      args.path.endsWith("a.md")
        ? new Promise<string>((resolve) => {
            releaseFirst = resolve;
          })
        : Promise.resolve("content of b"),
    );

    const first = useWorkspaceStore.getState().selectFile("/workspace/a.md");
    await useWorkspaceStore.getState().selectFile("/workspace/b.md");
    releaseFirst("content of a");
    await first;

    const state = useWorkspaceStore.getState();
    expect(state.selectedFile).toBe("/workspace/b.md");
    expect(state.fileContent).toBe("content of b");
  });
});
