import { strFromU8, unzipSync } from "fflate";

/**
 * Reads SKILL.md out of a team skill package. Packages are plain zips
 * (Deflate or stored) written by `teamclu-skillpack::zip_pack`, with SKILL.md
 * at the root; a packer that wrapped everything in a folder still works, the
 * shallowest `…/SKILL.md` wins. Same rules as iOS `SkillPackageReader`.
 */

/** The most SKILL.md may inflate to before we refuse to show it. */
export const MAX_SKILL_MARKDOWN_BYTES = 512 * 1024;

export class SkillPackageError extends Error {
  constructor(
    readonly code: "tooLarge" | "hashMismatch" | "http" | "notAZip",
    message: string,
  ) {
    super(message);
    this.name = "SkillPackageError";
  }
}

function depth(name: string): number {
  return name.split("/").filter(Boolean).length;
}

export function readSkillMarkdown(zip: Uint8Array): string | null {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zip, {
      filter: (file) =>
        (file.name === "SKILL.md" || file.name.endsWith("/SKILL.md")) &&
        file.originalSize <= MAX_SKILL_MARKDOWN_BYTES,
    });
  } catch {
    throw new SkillPackageError("notAZip", "not a zip");
  }
  const names = Object.keys(files).sort((a, b) => depth(a) - depth(b));
  if (names.length === 0) return null;
  return strFromU8(files[names[0]]);
}

/**
 * Drops a leading YAML front matter block. The page shows those fields as
 * rows already; repeating them on top of the prose only gets in the way.
 */
export function skillMarkdownBody(markdown: string): string {
  const text = markdown.startsWith("﻿") ? markdown.slice(1) : markdown;
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return text;
  const lines = text.split("\n");
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (close < 0) return text;
  return lines
    .slice(close + 1)
    .join("\n")
    .replace(/^[\r\n]+|[\r\n]+$/g, "");
}
