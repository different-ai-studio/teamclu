import { describe, it, expect, beforeEach } from "vitest";
import { useWorkspaceStore } from "../workspace";
import type { FileNode } from "../workspace";

describe("Workspace store (W-14)", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      expandedPaths: new Set<string>(),
      fileTree: [],
    });
  });

  it("W-14: flattenVisibleFileTree returns visible file paths in order", () => {
    useWorkspaceStore.setState({
      expandedPaths: new Set(["/dir"]),
    });
    const tree: FileNode[] = [
      { name: "a", path: "/a", type: "file" },
      {
        name: "dir",
        path: "/dir",
        type: "directory",
        children: [
          { name: "b", path: "/dir/b", type: "file" },
        ],
      },
    ];
    const flat = useWorkspaceStore.getState().flattenVisibleFileTree(tree);
    expect(flat).toEqual(["/a", "/dir/b"]);
  });
});
