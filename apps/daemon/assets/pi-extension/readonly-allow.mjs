/**
 * Built-in read-only allowlist for the Ask permission gate.
 *
 * A call is auto-allowed only when the tool is `read` inside the workspace,
 * or the shell command matches a fixed table (name and flags). Anything else
 * — unknown flags, shell metacharacters, paths outside the workspace, secret
 * filenames — returns false so the caller still asks.
 *
 * This is a string classification, not a proof the command has no effect.
 * The tables stay small on purpose. `edit` / `write` are never allowed here.
 */

import fs from "node:fs";
import path from "node:path";

const MAX_COMMAND_CHARS = 2000;

/** Shell syntax that can run a second command or expand into one. */
const SHELL_META = /[|&;<>`$(){}\n\r]/;

const PS_ALIASES = {
  pwd: "get-location",
  gl: "get-location",
  ls: "get-childitem",
  dir: "get-childitem",
  gci: "get-childitem",
  cat: "get-content",
  gc: "get-content",
  type: "get-content",
  echo: "write-output",
};

/**
 * @param {string} toolName
 * @param {Record<string, unknown>} input
 * @param {string} cwd workspace root; pi is spawned with this as its cwd
 * @returns {boolean}
 */
export function isReadonlyAutoAllowed(toolName, input, cwd) {
  if (typeof toolName !== "string" || typeof cwd !== "string" || !cwd.trim()) return false;
  const params = input && typeof input === "object" ? input : {};
  if (toolName === "read") return allowRead(params, cwd);
  if (toolName !== "bash" && toolName !== "powershell") return false;
  const command = params.command;
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > MAX_COMMAND_CHARS) return false;
  if (SHELL_META.test(trimmed)) return false;
  const tokens = tokenize(trimmed);
  if (!tokens || tokens.length === 0) return false;
  if (toolName === "bash") return allowBash(tokens, cwd);
  return allowPowershell(tokens, cwd);
}

function allowRead(input, cwd) {
  const paths = [];
  for (const key of ["path", "file_path", "filePath"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) paths.push(value.trim());
  }
  if (paths.length === 0) return false;
  return paths.every((candidate) => isInsideWorkspace(candidate, cwd, false));
}

function allowBash(tokens, cwd) {
  if (isHelpOnly(tokens)) return true;
  switch (tokens[0]) {
    case "pwd":
    case "whoami":
    case "true":
    case "false":
    case "uptime":
    case "cal":
      return tokens.length === 1;
    case "echo":
      return true;
    case "uname":
      return walk(tokens, 1, { noArg: flags("-a", "-s", "-r", "-m", "-n", "-p", "-o"), clusters: "asrmnpo" }, cwd, "none");
    case "id":
      return walk(tokens, 1, { noArg: flags("-u", "-g", "-n", "-G", "-r"), clusters: "ugnGr" }, cwd, "none");
    case "which":
      return allowWhich(tokens);
    case "type":
      return tokens.length === 2 && isBareWord(tokens[1]);
    case "basename":
    case "dirname":
    case "realpath":
      return tokens.length === 2 && isInsideWorkspace(tokens[1], cwd, false);
    case "ls":
      return walk(
        tokens,
        1,
        {
          noArg: flags("--all", "--almost-all", "--human-readable", "--directory", "--classify", "--reverse", "--help"),
          clusters: "lah1AFRFdtrSns",
        },
        cwd,
        "workspace-list",
      );
    case "date":
      return allowDate(tokens);
    case "find":
      return allowFind(tokens, cwd);
    case "git":
      return allowGit(tokens, cwd);
    default:
      return false;
  }
}

function allowPowershell(tokens, cwd) {
  if (isHelpOnly(tokens)) return true;
  const command = PS_ALIASES[tokens[0].toLowerCase()] ?? tokens[0].toLowerCase();
  const rest = tokens.slice(1);
  switch (command) {
    case "get-location":
      return rest.length === 0;
    case "write-output":
      return walk(rest, 0, { noArg: flags("-noenumerate"), caseInsensitive: true }, cwd, "echo");
    case "get-date":
      return walk(
        rest,
        0,
        {
          noArg: flags("-asutc"),
          arg: new Map([
            ["-format", "string"],
            ["-uformat", "string"],
            ["-displayhint", "string"],
          ]),
          caseInsensitive: true,
        },
        cwd,
        "none",
      );
    case "get-childitem":
      return walk(
        rest,
        0,
        {
          noArg: flags("-force", "-recurse", "-name", "-file", "-directory", "-hidden"),
          arg: new Map([
            ["-depth", "number"],
            ["-filter", "filter"],
            ["-include", "filter"],
            ["-exclude", "filter"],
            ["-path", "workspace-list"],
            ["-literalpath", "workspace-list"],
          ]),
          caseInsensitive: true,
        },
        cwd,
        "workspace-list",
      );
    case "get-content":
      return walk(
        rest,
        0,
        {
          noArg: flags("-raw"),
          arg: new Map([
            ["-path", "workspace-file"],
            ["-literalpath", "workspace-file"],
            ["-totalcount", "number"],
            ["-tail", "number"],
            ["-head", "number"],
            ["-first", "number"],
            ["-encoding", "string"],
          ]),
          caseInsensitive: true,
        },
        cwd,
        "workspace-file",
      );
    case "git":
      return allowGit(tokens, cwd);
    default:
      return false;
  }
}

function allowWhich(tokens) {
  if (tokens.length === 2 && isBareWord(tokens[1])) return true;
  if (tokens.length === 3 && tokens[1] === "-a" && isBareWord(tokens[2])) return true;
  return false;
}

function allowDate(tokens) {
  return walk(
    tokens,
    1,
    {
      noArg: flags("-u", "--utc", "--universal", "-R", "--rfc-email", "-I", "-Idate", "-Ihours", "-Iminutes", "-Iseconds", "-Ins"),
      arg: new Map([
        ["-d", "string"],
        ["--date", "string"],
        ["--iso-8601", "string"],
        ["--rfc-3339", "string"],
      ]),
    },
    "",
    "format",
  );
}

function allowFind(tokens, cwd) {
  return walk(
    tokens,
    1,
    {
      noArg: flags("-print", "-print0", "-empty", "-readable"),
      arg: new Map([
        ["-name", "string"],
        ["-iname", "string"],
        ["-type", "string"],
        ["-path", "string"],
        ["-wholename", "string"],
        ["-regex", "string"],
        ["-size", "string"],
        ["-newer", "string"],
        ["-maxdepth", "number"],
        ["-mindepth", "number"],
        ["-mtime", "number"],
      ]),
    },
    cwd,
    "workspace-list",
  );
}

function allowGit(tokens, cwd) {
  // Literal `git` only. `Git` stays an ask; bash treats the binary name as case-sensitive.
  if (tokens[0] !== "git") return false;
  const sub = tokens[1];
  if (!sub) return false;
  /** @type {Record<string, { noArg: Set<string>, arg?: Map<string, string>, clusters?: string, numericShort?: boolean }>} */
  const table = {
    status: {
      noArg: flags("-s", "-b", "--short", "--branch", "--porcelain"),
      clusters: "sb",
    },
    diff: {
      noArg: flags("--stat", "--name-only", "--name-status", "--cached", "--staged", "--numstat", "--shortstat"),
    },
    log: {
      noArg: flags("--oneline", "--stat", "--name-only", "--name-status", "--reverse"),
      arg: new Map([
        ["-n", "number"],
        ["--max-count", "number"],
      ]),
      numericShort: true,
    },
    show: {
      noArg: flags("--stat", "--name-only", "--name-status", "--oneline", "--no-patch"),
    },
  };
  const spec = table[sub];
  if (!spec) return false;
  // `git diff` and `git show <rev>` print every changed file, including ones
  // `read` refuses. Secret names are only checked on arguments, so an unscoped
  // diff or show is an ask unless a summary flag omits the file body.
  if ((sub === "diff" || sub === "show") && !gitOmitsFileBody(tokens)) return false;
  return walk(tokens, 2, spec, cwd, "git");
}

/** Flags that list names or stats and do not print file contents. */
const GIT_NO_BODY = flags(
  "--stat",
  "--name-only",
  "--name-status",
  "--numstat",
  "--shortstat",
  "--oneline",
  "--no-patch",
);

function gitOmitsFileBody(tokens) {
  for (let i = 2; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--") break;
    if (!token.startsWith("--")) continue;
    const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (GIT_NO_BODY.has(name)) return true;
  }
  return false;
}

/**
 * @param {string[]} tokens
 * @param {number} start
 * @param {{ noArg?: Set<string>, arg?: Map<string, string>, clusters?: string, numericShort?: boolean, caseInsensitive?: boolean }} spec
 * @param {string} cwd
 * @param {"none"|"format"|"echo"|"git"|"workspace-list"|"workspace-file"} positionalKind
 */
function walk(tokens, start, spec, cwd, positionalKind) {
  const noArg = spec.noArg ?? new Set();
  const arg = spec.arg ?? new Map();
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--") {
      for (const rest of tokens.slice(i + 1)) {
        if (!acceptPositional(rest, positionalKind, cwd)) return false;
      }
      return true;
    }
    if (spec.numericShort && /^-\d+$/.test(token)) continue;
    if (token.startsWith("-") && !token.startsWith("+")) {
      const parsed = parseFlag(token, spec.caseInsensitive === true, arg);
      if (!parsed) return false;
      if (noArg.has(parsed.flag)) {
        if (parsed.attached) return false;
        continue;
      }
      const kind = arg.get(parsed.flag);
      if (!kind) {
        if (spec.clusters && isCluster(parsed.flag, spec.clusters)) continue;
        return false;
      }
      let value = parsed.value;
      if (!parsed.attached) {
        value = tokens[++i];
        if (value === undefined) return false;
      }
      if (!checkArg(kind, value, cwd)) return false;
      continue;
    }
    if (!acceptPositional(token, positionalKind, cwd)) return false;
  }
  return true;
}

function parseFlag(token, caseInsensitive, arg) {
  let flag = token;
  let value;
  let attached = false;
  if (token.startsWith("--")) {
    const eq = token.indexOf("=");
    if (eq !== -1) {
      flag = token.slice(0, eq);
      value = token.slice(eq + 1);
      attached = true;
    }
  } else if (caseInsensitive) {
    const colon = token.indexOf(":");
    if (colon > 1) {
      flag = token.slice(0, colon);
      value = token.slice(colon + 1);
      attached = true;
    }
  }
  if (caseInsensitive) flag = flag.toLowerCase();
  if (!attached && !token.startsWith("--")) {
    for (const name of arg.keys()) {
      if (name.startsWith("--") || name.length !== 2) continue;
      const raw = caseInsensitive ? token.toLowerCase() : token;
      if (raw.startsWith(name) && raw.length > name.length) {
        return { flag: name, value: raw.slice(name.length), attached: true };
      }
    }
  }
  return { flag, value, attached };
}

function isCluster(flag, letters) {
  if (!/^-[A-Za-z0-9]+$/.test(flag) || flag.length < 2) return false;
  for (const ch of flag.slice(1)) {
    if (!letters.includes(ch)) return false;
  }
  return true;
}

function checkArg(kind, value, cwd) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (kind === "number") return /^-?\d+$/.test(value);
  if (kind === "string") return true;
  if (kind === "filter") return !isSecretName(value);
  if (kind === "workspace-list") return isInsideWorkspace(value, cwd, true);
  if (kind === "workspace-file") return isInsideWorkspace(value, cwd, false);
  return false;
}

function acceptPositional(token, kind, cwd) {
  if (kind === "none") return false;
  if (kind === "echo") return true;
  if (kind === "format") return token.startsWith("+");
  if (kind === "git") {
    if (token.startsWith("~") || token.includes(":")) return false;
    if (isSecretName(token)) return false;
    if (/[\\/]/.test(token) || token === ".." || token.startsWith("..")) {
      return isInsideWorkspace(token, cwd, false);
    }
    return true;
  }
  if (kind === "workspace-list") return isInsideWorkspace(token, cwd, true);
  if (kind === "workspace-file") return isInsideWorkspace(token, cwd, false);
  return false;
}

/** A program plus a single help flag and no other flags. `rm -rf --help` still asks.
 * `-h` is not help: GNU `shutdown -h` halt/hibernate. `--help` and PowerShell `-?` stay. */
function isHelpOnly(tokens) {
  if (tokens.length < 2) return false;
  const last = tokens[tokens.length - 1].toLowerCase();
  if (last !== "--help" && last !== "-?") return false;
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i].startsWith("-")) return false;
  }
  return true;
}

function isBareWord(token) {
  return Boolean(token) && !token.startsWith("-") && !/[\\/]/.test(token) && !token.startsWith("~");
}

function flags(...names) {
  return new Set(names);
}

function isSecretName(candidate) {
  const base = candidate.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (!base) return false;
  if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(base)) return true;
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".pfx") || base.endsWith(".p12")) return true;
  if (base.includes("secret") || base.includes("credential")) return true;
  return false;
}

/** PowerShell providers (`Env:`, `HKCU:`) and UNC paths are not workspace files. */
function isProviderOrUnc(candidate) {
  if (candidate.startsWith("\\\\") || candidate.startsWith("//")) return true;
  if (/^[A-Za-z][A-Za-z0-9]*:/.test(candidate) && !/^[A-Za-z]:([\\/]|$)/.test(candidate)) return true;
  return false;
}

/** Shells expand a leading `~` to a home directory before the command runs. */
function looksLikeHomePath(raw) {
  return raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\") || /^~[^/\\]/.test(raw);
}

/** bash `.*` matches `.` and `..`; `..*` matches `..`. Quoted tokens already lost their quotes. */
function globEscapesWorkspace(raw) {
  if (!/[*?\[]/.test(raw)) return false;
  for (const part of raw.split(/[\\/]/)) {
    if (!part) continue;
    if (part === ".*" || part.startsWith(".*") || part.includes("..")) return true;
  }
  return false;
}

function isInsideWorkspace(candidate, cwd, allowGlob) {
  if (typeof candidate !== "string") return false;
  const raw = candidate.trim();
  if (!raw || isProviderOrUnc(raw) || isSecretName(raw) || looksLikeHomePath(raw)) return false;
  if (!allowGlob && /[*?\[]/.test(raw)) return false;
  if (allowGlob && globEscapesWorkspace(raw)) return false;
  const root = path.resolve(cwd);
  const resolved = path.resolve(root, raw);
  let finalPath = resolved;
  try {
    finalPath = fs.realpathSync(resolved);
  } catch {
    try {
      const parent = path.dirname(resolved);
      finalPath = path.join(fs.realpathSync(parent), path.basename(resolved));
    } catch {
      finalPath = resolved;
    }
  }
  const rel = path.relative(root, finalPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return !isSecretName(finalPath);
}

/** Split on whitespace, honoring single and double quotes. Unbalanced quotes fail closed. */
function tokenize(command) {
  /** @type {string[]} */
  const tokens = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = "";
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote) return null;
  if (current) tokens.push(current);
  return tokens;
}
