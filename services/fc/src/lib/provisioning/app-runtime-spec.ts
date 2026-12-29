import { ApiError } from "../http-utils.js";
import {
  LAYER_MOUNTS,
  interpreterFor,
  layerRootOf,
  parseLayerRef,
  pathLookup,
  providedMounts,
  startProgram,
  type LayerRef,
} from "./app-runtime-profiles.js";

export type AppBuildKind =
  | "node"
  | "python"
  | "go"
  | "php"
  | "java"
  | "container";

export const BUILD_KINDS: readonly AppBuildKind[] = [
  "node",
  "python",
  "go",
  "php",
  "java",
  "container",
];

export interface AppBuildSpec {
  kind: AppBuildKind;
  output: string;
  command?: string;
  dockerfile?: string;
  context?: string;
}

export interface AppStartSpec {
  /** FC `runtime`. Required unless kind is container (then forced to custom-container). */
  fcRuntime?: string;
  command?: string[];
  args?: string[];
  port: number;
  /** [] attaches no layers; non-empty lists exactly the requested layer refs. */
  layers?: string[];
  healthCheckPath?: string;
  /**
   * Keep one instance running so nobody waits for a cold start ("保持在线").
   * Applied at finalize as the function's minimum instance count (1 or 0), on
   * every deploy, so the declaration — not a hand edit in the console — is what
   * the provider ends up with. Omitted means off.
   */
  alwaysOn?: boolean;
}

export interface AppViewSpec {
  id: string;
  title: string;
  description?: string;
  path: string;
  paramsSchema?: Record<string, unknown>;
}

export interface AppDeployDeclaration {
  build: AppBuildSpec;
  start: AppStartSpec;
  views?: AppViewSpec[];
}

export const FC_CODE_RUNTIMES: readonly string[] = [
  "custom",
  "custom.debian10",
  "custom.debian11",
  "custom.debian12",
];

export const CONTAINER_RUNTIME_FC = "custom-container";

export function isContainerKind(kind: string): boolean {
  return kind === "container";
}

export function layerArn(region: string, name: string, version: number): string {
  return `acs:fc:${region}:official:layers/${name}/versions/${version}`;
}

/**
 * The layer ARNs to send to Function Compute.
 *
 * The deploy region is unavailable at parse time, so official layer shorthand
 * is expanded here and a full ARN naming another region is refused. FC would refuse
 * it too, a build-and-deploy later, as `cross-region access is not allowed` —
 * which names no region you could have used instead.
 */
export function resolveLayers(
  region: string,
  kind: AppBuildKind,
  layers: string[] | undefined,
): string[] {
  if (layers === undefined) {
    if (isContainerKind(kind)) return [];
    throw new ApiError(400, "validation_failed", "start.layers is required for non-container apps — choose explicit layer versions from `amuxd app runtime`, or use [] for none");
  }
  if (layers.length === 0) return [];
  return layers.map((raw) => {
    const ref = requireLayerRef(raw);
    if (ref.kind === "shorthand") return layerArn(region, ref.name, ref.version);
    if (ref.region !== region) {
      const fix =
        ref.kind === "official"
          ? `write "${ref.name}:${ref.version}" and the region is filled in for you, or use ${layerArn(region, ref.name, ref.version)}`
          : `use the ${region} copy of that layer`;
      throw new ApiError(
        400,
        "validation_failed",
        `start.layers names a layer in ${ref.region}, but this app deploys to ${region} — a layer ARN must match the deploy region. To fix: ${fix}.`,
      );
    }
    return raw.trim();
  });
}

/** Shape-check a layer reference without needing to know the region yet. */
function requireLayerRef(raw: string): LayerRef {
  const ref = parseLayerRef(raw);
  if (!ref) {
    throw new ApiError(
      400,
      "validation_failed",
      `start.layers contains an invalid layer reference: ${raw} (expected an FC layer ARN, or "Name:version" for an official layer)`,
    );
  }
  return ref;
}

function isBuildKind(raw: string): raw is AppBuildKind {
  return (BUILD_KINDS as readonly string[]).includes(raw);
}

function requireObject(raw: unknown, label: string): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "validation_failed", `${label} must be an object`);
  }
  return raw as Record<string, unknown>;
}

function rejectLegacyShape(raw: Record<string, unknown>): void {
  const hasRuntime = Object.prototype.hasOwnProperty.call(raw, "runtime");
  const hasEntry = Object.prototype.hasOwnProperty.call(raw, "entry");
  if (hasRuntime || hasEntry) {
    throw new ApiError(
      400,
      "validation_failed",
      "teamclu.app.json uses the legacy runtime/entry shape — replace with build + start (see FC runtime passthrough contract)",
    );
  }
}

function parseStringArray(raw: unknown, label: string, { required }: { required: boolean }): string[] | undefined {
  if (raw === undefined) {
    if (required) {
      throw new ApiError(400, "validation_failed", `${label} is required`);
    }
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new ApiError(400, "validation_failed", `${label} must be an array of strings`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw new ApiError(400, "validation_failed", `${label} must be an array of non-empty strings`);
    }
    out.push(item);
  }
  return out;
}

/** Default listen port. FC's own default, and what every template uses. */
const DEFAULT_PORT = 9000;

function parsePort(raw: unknown): number {
  if (raw === undefined) return DEFAULT_PORT;
  const port = typeof raw === "number" ? raw : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ApiError(400, "validation_failed", "start.port must be a TCP port between 1 and 65535");
  }
  return port;
}

function parseBuild(raw: unknown): AppBuildSpec {
  const b = requireObject(raw, "build");
  const kindRaw = typeof b.kind === "string" ? b.kind.trim() : "";
  if (!kindRaw || !isBuildKind(kindRaw)) {
    throw new ApiError(
      400,
      "validation_failed",
      `build.kind must be one of: ${BUILD_KINDS.join(", ")}`,
    );
  }
  const container = isContainerKind(kindRaw);
  const outputDefault = kindRaw === "node" ? ".output" : ".";
  const output =
    typeof b.output === "string" && b.output.trim()
      ? b.output.trim()
      : outputDefault;
  const command =
    typeof b.command === "string" && b.command.trim() ? b.command.trim() : undefined;
  if (container) {
    const dockerfile =
      typeof b.dockerfile === "string" && b.dockerfile.trim()
        ? b.dockerfile.trim()
        : "Dockerfile";
    const context =
      typeof b.context === "string" && b.context.trim() ? b.context.trim() : ".";
    return { kind: kindRaw, output, command, dockerfile, context };
  }
  return { kind: kindRaw, output, command };
}

function parseStart(build: AppBuildSpec, raw: unknown): AppStartSpec {
  const s = requireObject(raw, "start");
  if (Object.prototype.hasOwnProperty.call(s, "entry")) {
    throw new ApiError(400, "validation_failed", "start.entry is no longer supported. Declare start.fcRuntime, start.command, start.args and start.layers explicitly; run `amuxd app runtime` for available choices.");
  }
  if (!isContainerKind(build.kind) && s.port === undefined) {
    throw new ApiError(400, "validation_failed", "start.port is required for non-container apps");
  }
  const port = parsePort(s.port);
  const healthCheckPath =
    typeof s.healthCheckPath === "string" ? s.healthCheckPath.trim() : "";
  if (healthCheckPath && !healthCheckPath.startsWith("/")) {
    throw new ApiError(400, "validation_failed", "start.healthCheckPath must start with /");
  }
  if (s.alwaysOn !== undefined && s.alwaysOn !== null && typeof s.alwaysOn !== "boolean") {
    throw new ApiError(400, "validation_failed", "start.alwaysOn must be true or false");
  }
  const alwaysOn = s.alwaysOn === true;

  let layers: string[] | undefined;
  if (s.layers !== undefined) {
    layers = parseStringArray(s.layers, "start.layers", { required: true }) ?? [];
    // Shape only. The region check needs the deploy region, which this file is
    // written without, so it waits for `resolveLayers`.
    for (const raw of layers) requireLayerRef(raw);
  }

  const container = isContainerKind(build.kind);
  const fcRuntimeRaw = typeof s.fcRuntime === "string" ? s.fcRuntime.trim() : "";

  if (container) {
    if (fcRuntimeRaw && fcRuntimeRaw !== CONTAINER_RUNTIME_FC) {
      throw new ApiError(
        400,
        "validation_failed",
        `start.fcRuntime for container must be "${CONTAINER_RUNTIME_FC}" when set`,
      );
    }
    const command = parseStringArray(s.command, "start.command", { required: false });
    const args = parseStringArray(s.args, "start.args", { required: false });
    return {
      ...(fcRuntimeRaw ? { fcRuntime: fcRuntimeRaw } : {}),
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      port,
      ...(layers !== undefined ? { layers } : {}),
      ...(healthCheckPath ? { healthCheckPath } : {}),
      ...(alwaysOn ? { alwaysOn } : {}),
    };
  }

  if (!fcRuntimeRaw) {
    throw new ApiError(400, "validation_failed", "start.fcRuntime is required for non-container apps");
  }
  if (!(FC_CODE_RUNTIMES as readonly string[]).includes(fcRuntimeRaw)) {
    throw new ApiError(
      400,
      "validation_failed",
      `start.fcRuntime must be one of: ${FC_CODE_RUNTIMES.join(", ")}`,
    );
  }
  const command = parseStringArray(s.command, "start.command", { required: true }) ?? [];
  if (command.length === 0) {
    throw new ApiError(400, "validation_failed", "start.command must be a non-empty array for non-container apps");
  }
  const args = parseStringArray(s.args, "start.args", { required: true }) ?? [];
  if (layers === undefined) {
    throw new ApiError(400, "validation_failed", "start.layers is required for non-container apps — choose explicit layer versions from `amuxd app runtime`, or use [] for none");
  }
  return {
    fcRuntime: fcRuntimeRaw,
    command,
    args,
    port,
    layers,
    ...(healthCheckPath ? { healthCheckPath } : {}),
    ...(alwaysOn ? { alwaysOn } : {}),
  };
}

/**
 * The layers a passthrough declaration ends up with, named without a region.
 *
 * An omitted list is invalid for code apps, but callers may still check an
 * incomplete spec before parsing.
 */
function effectiveLayerRefs(layers: string[] | undefined): LayerRef[] {
  if (layers === undefined) return [];
  return layers.map(requireLayerRef);
}

/**
 * Refuse a start command the chosen image and layers cannot run, and name the
 * one that would work.
 *
 * Throws for what the environment table proves impossible; returns advisories
 * for what merely looks wrong. A layer whose mount path is unverified makes a
 * rule step aside rather than guess — blocking a working deploy on our own
 * ignorance is worse than the round-trip it saves.
 */
export function checkStartEnvironment(build: AppBuildSpec, start: AppStartSpec): string[] {
  if (isContainerKind(build.kind)) return [];
  const program = startProgram(start.command, start.args);
  if (!program) return [];
  const fcRuntime = start.fcRuntime ?? "";
  const refs = effectiveLayerRefs(start.layers);
  // The interpreter this image ships for the app's language, which is a fact
  // even for a kind that has no short form.
  const shipped = interpreterFor(fcRuntime, build.kind);
  const where = program.viaShell ? "the shell script in start.args" : "start.command";

  // The command reaches into a layer's mount point. If every attached layer is
  // one we know, we can say for certain whether that path will be there.
  if (program.form === "absolute") {
    const root = layerRootOf(program.token);
    if (root) {
      const { mounts, hasUnknown } = providedMounts(refs);
      if (!hasUnknown && !mounts.includes(root)) {
        const attached = refs.length
          ? refs.map((r) => `${r.name}:${r.version}`).join(", ")
          : "none";
        const provider = Object.entries(LAYER_MOUNTS).find(([, m]) => m === root)?.[0];
        const fix = provider
          ? `attach it with "layers": ["${provider}:<version>"]`
          : `attach the layer that provides ${root}`;
        const instead = shipped ? shipped.path : "an interpreter the image already ships";
        throw new ApiError(
          400,
          "validation_failed",
          `${where} runs ${program.token}, but nothing mounts ${root} — layers attached: ${attached}. To fix: ${fix}, or run ${instead}.`,
        );
      }
    }
  }

  // A bare name resolves through PATH to the image's own interpreter, never a
  // layer's. On debian10 `node` is not there at all; on Debian 9 everything is
  // there but too old to run code written today.
  const warnings: string[] = [];
  if (program.form === "bare") {
    const found = pathLookup(fcRuntime, program.basename);
    const alternative = shipped
      ? shipped.path
      : "an absolute path to the interpreter you mean";
    if (found.kind === "absent") {
      throw new ApiError(
        400,
        "validation_failed",
        `${where} runs "${program.basename}", which is not on PATH in the ${fcRuntime} image. To fix: run ${alternative}.`,
      );
    }
    // Stale, not absent: Debian 9's interpreters are old enough to be a trap,
    // but apps are serving traffic on them right now. Refusing would block a
    // working deploy to protect it from a hazard it has already survived, which
    // is the same overreach as silently re-profiling a live app. Say so loudly
    // and let the author decide.
    if (found.kind === "resolves" && fcRuntime === "custom") {
      warnings.push(
        `${where} runs "${program.basename}", which on fcRuntime "custom" (Debian 9) is ${program.basename} ${found.version} — old enough that modern syntax and packages will fail. Consider fcRuntime "custom.debian10" and ${alternative}.`,
      );
    } else if (found.kind === "resolves" && shipped && found.path !== shipped.path) {
      // The name resolves, but to a different interpreter than this kind wants,
      // and nothing anywhere says so.
      warnings.push(
        `${where} runs "${program.basename}", which resolves to ${found.path} on ${fcRuntime} — not ${shipped.path}. The function will run ${found.version}.`,
      );
    }
  }
  return warnings;
}

const VIEW_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function parseViews(raw: unknown): AppViewSpec[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new ApiError(400, "validation_failed", "views in teamclu.app.json must be an array");
  }
  const seen = new Set<string>();
  const out: AppViewSpec[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = requireObject(raw[i], `teamclu.app.json views[${i}]`);
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const path = typeof item.path === "string" ? item.path.trim() : "";
    if (!VIEW_ID_RE.test(id)) {
      throw new ApiError(400, "validation_failed", `views[${i}].id must match ${VIEW_ID_RE}`);
    }
    if (seen.has(id)) {
      throw new ApiError(400, "validation_failed", `duplicate view id "${id}" in teamclu.app.json`);
    }
    seen.add(id);
    if (!title) {
      throw new ApiError(400, "validation_failed", `views[${i}].title is required`);
    }
    if (!path.startsWith("/") || path.startsWith("//")) {
      throw new ApiError(400, "validation_failed", `views[${i}].path must be a relative path starting with /`);
    }
    const view: AppViewSpec = { id, title, path };
    const descRaw =
      typeof item.description === "string" && item.description.trim()
        ? item.description.trim()
        : typeof item.summary === "string" && item.summary.trim()
          ? item.summary.trim()
          : "";
    if (descRaw) {
      view.description = descRaw;
    }
    if (item.paramsSchema !== undefined) {
      if (!item.paramsSchema || typeof item.paramsSchema !== "object" || Array.isArray(item.paramsSchema)) {
        throw new ApiError(400, "validation_failed", `views[${i}].paramsSchema must be an object`);
      }
      view.paramsSchema = item.paramsSchema as Record<string, unknown>;
    }
    out.push(view);
  }
  return out;
}

export function parseAppDeployDeclaration(raw: unknown): AppDeployDeclaration {
  const root = requireObject(raw, "teamclu.app.json");
  rejectLegacyShape(root);
  if (root.build === undefined) {
    throw new ApiError(400, "validation_failed", "build is required in teamclu.app.json");
  }
  if (root.start === undefined) {
    throw new ApiError(400, "validation_failed", "start is required in teamclu.app.json");
  }
  const build = parseBuild(root.build);
  const start = parseStart(build, root.start);
  const views = parseViews(root.views);
  for (const warning of checkStartEnvironment(build, start)) {
    console.warn(`[apps] teamclu.app.json: ${warning}`);
  }
  return views ? { build, start, views } : { build, start };
}

export function parseDeclaredBuildKind(raw: unknown): AppBuildKind | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") {
    throw new ApiError(400, "validation_failed", "build.kind must be a string");
  }
  const kind = raw.trim();
  if (!kind) return undefined;
  if (!isBuildKind(kind)) {
    throw new ApiError(
      400,
      "validation_failed",
      `build.kind must be one of: ${BUILD_KINDS.join(", ")}`,
    );
  }
  return kind;
}
