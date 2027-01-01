/** Partner domain: `teamclu partner <skill|pack> <action> …` */
import {
  getPartnerPackStatus,
  publishPartnerPack,
  publishPartnerSkill,
  resolvePartnerEnv,
  rollbackPartnerPack,
} from "./commands.mjs";

function printHelp(code = 0) {
  console.error(
    [
      "Usage: teamclu partner <resource> <action> [options]",
      "",
      "Commands:",
      "  partner skill publish <dir> --provider <p> [--slug <s>] --changelog <text>",
      "  partner pack publish <pack.yaml> --provider <p> [--changelog <text>] [--skip-npm-check]",
      "  partner pack status --provider <p> --pack <slug>",
      "  partner pack rollback --provider <p> --pack <slug> --to-revision <N> [--changelog <text>]",
      "",
      "Env:",
      "  TEAMCLU_PARTNER_PUBLISH_SECRET            required (Authorization: Bearer)",
      "  TEAMCLU_PARTNER_API_BASE or TEAMCLU_API_BASE  optional (default https://api.teamclu.cn)",
    ].join("\n"),
  );
  process.exit(code);
}

function parseFlags(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") printHelp(0);
    else if (a === "--skip-npm-check") flags.skipNpmCheck = true;
    else if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[++i];
      if (val === undefined) {
        console.error(`Missing value for --${key}`);
        printHelp(2);
      }
      flags[key] = val;
    } else if (a.startsWith("-")) {
      console.error(`Unknown flag: ${a}`);
      printHelp(2);
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

export async function runPartner(argv) {
  const [resource, action, ...rest] = argv;
  if (!resource || resource === "-h" || resource === "--help") printHelp(0);
  if (!action || action === "-h" || action === "--help") printHelp(0);

  const { flags, positionals } = parseFlags(rest);
  const { base, secret } = resolvePartnerEnv();

  if (resource === "skill" && action === "publish") {
    const dir = positionals[0];
    if (!dir || !flags.provider || !flags.changelog) printHelp(2);
    await publishPartnerSkill({
      dir,
      provider: flags.provider,
      slug: flags.slug,
      changelog: flags.changelog,
      base,
      secret,
    });
    return;
  }

  if (resource === "pack" && action === "publish") {
    const manifestPath = positionals[0];
    if (!manifestPath || !flags.provider) printHelp(2);
    await publishPartnerPack({
      manifestPath,
      provider: flags.provider,
      changelog: flags.changelog,
      skipNpmCheck: Boolean(flags.skipNpmCheck),
      base,
      secret,
    });
    return;
  }

  if (resource === "pack" && action === "status") {
    if (!flags.provider || !flags.pack) printHelp(2);
    await getPartnerPackStatus({
      provider: flags.provider,
      pack: flags.pack,
      base,
      secret,
    });
    return;
  }

  if (resource === "pack" && action === "rollback") {
    if (!flags.provider || !flags.pack || !flags["to-revision"]) printHelp(2);
    await rollbackPartnerPack({
      provider: flags.provider,
      pack: flags.pack,
      toRevision: Number(flags["to-revision"]),
      changelog: flags.changelog,
      base,
      secret,
    });
    return;
  }

  console.error(`Unknown partner command: ${resource} ${action}`);
  printHelp(2);
}
