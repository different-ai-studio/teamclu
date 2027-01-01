import { registerEnvironmentApiGrants } from "./app-api-environment-grants.js";
import { purgeHostedRepository } from "../forge/inventory.js";
import { registerApiDiagnostics } from "./app-api-diagnostics.js";
import { registerApiConfirmations } from "./app-api-confirmations.js";
import { registerApiRequests } from "./app-api-requests.js";
import { registerApiCatalog } from "./app-api-catalog.js";
import { registerAppApiStageOne } from "./app-api-stage-one.js";
import { readStageOneManagementConfig, type StageOneManagementConfig } from "../app-api/stage-one.js";
import type { AppCopyTick } from "../app-copy/runtime.js";
import { registerDiagnostics } from "./diagnostics.js";
import { registerAuth } from "./auth.js";
import { registerSso } from "./sso.js";
import { registerTeams } from "./teams.js";
import { registerSessions } from "./sessions.js";
import { appTickDeps, registerApps } from "./apps.js";
import { registerAppGitRoutes, registerGit } from "../forge/git-routes.js";
import { forgeHeartbeatFromEnv } from "../forge/index.js";
import { registerMessages } from "./messages.js";
import { registerSessionAttachments } from "./session-attachments.js";
import { registerInvites } from "./invites.js";
import { registerWorkspaces } from "./workspaces.js";
import { registerSystem } from "./system.js";
import { registerActors } from "./actors.js";
import { registerNotifications } from "./notifications.js";
import { registerIdeas } from "./ideas.js";
import { registerShortcuts } from "./shortcuts.js";
import { registerRuntime } from "./runtime.js";
import { registerAttachments } from "./attachments.js";
import { registerTelemetry } from "./telemetry.js";
import { registerConfig } from "./config.js";
import { registerDirectory } from "./directory.js";
import { registerSync } from "./sync.js";
import { registerTeamShare } from "./team-share.js";
import { registerTeamCredits } from "./team-credits.js";
import { registerStripe } from "./stripe.js";
import { registerAccount } from "./account.js";
import { registerTeamSkills } from "./team-skills.js";
import { registerMarketplace } from "./marketplace.js";
import { registerPartnerCatalog } from "./partner-catalog.js";
import { registerTeamMcp } from "./team-mcp.js";
import { registerTeamCapabilityPacks } from "./team-capability-packs.js";
import { registerApprovals } from "./approvals.js";
import { registerTeamEnvSecrets } from "./team-env-secrets.js";
import { registerWecomBotLeases } from "./wecom-bot-leases.js";
import { registerKnowledgeAcl } from "./knowledge-acl.js";
import { registerDocumentLibraries } from "./document-libraries.js";
import { registerTeamDocuments } from "./team-documents.js";
import { registerDocumentTrash } from "./document-trash.js";
import { registerOrgRoles } from "./org-roles.js";
import { registerAdmin } from "./admin.js";
import { registerWikiMaintainer } from "./wiki-maintainer.js";
import { registerUiTemplates } from "./ui-templates.js";
import { registerMemories } from "./memories.js";

export function registerAllRoutes(router, appCopyAvailable?: () => boolean, appCopyTick?: AppCopyTick, stageOneManagement: StageOneManagementConfig | null = readStageOneManagementConfig()) {
  registerEnvironmentApiGrants(router);
  registerApiCatalog(router, stageOneManagement);
  registerApiDiagnostics(router, stageOneManagement);
  registerApiConfirmations(router, stageOneManagement);
  registerApiRequests(router, stageOneManagement);
  registerAppApiStageOne(router, stageOneManagement);
  registerAuth(router);
  // Owns /v1/auth/sso/* and /v1/teams/:teamId/sso/*; the team-scoped half must
  // precede workspaces' broader team match, like every team module below.
  registerSso(router);
  registerDiagnostics(router);
  registerAccount(router);
  registerTeams(router);
  registerSessions(router);
  registerApps(router, appTickDeps({ purgeHostedRepository, forgeHeartbeat: forgeHeartbeatFromEnv(), appCopyAvailable, appCopyTick }));
  registerAppGitRoutes(router);
  registerGit(router);
  registerMessages(router);
  registerSessionAttachments(router);
  registerInvites(router);
  // team-share routes must be registered BEFORE workspaces so the new merged
  // GET /v1/teams/:teamId/workspace-config wins over
  // the legacy default/pinned-workspace GET in workspaces.ts. The legacy
  // PUT remains reachable since it's a distinct verb.
  registerTeamShare(router);
  // Same ordering reason as team-share / team-skills: these own
  // /v1/teams/:teamId/credits* and must not be shadowed by the broader team
  // match in workspaces.
  registerTeamCredits(router);
  // Not under /v1/teams/:teamId, so registration order is irrelevant here —
  // unlike the team-scoped routes above, which must precede workspaces.
  registerStripe(router);
  // Before workspaces for the same reason team-share is: these own
  // /v1/teams/:teamId/skills* and must not be shadowed by a broader match.
  registerTeamSkills(router);
  registerMarketplace(router);
  registerPartnerCatalog(router);
  registerAdmin(router);
  // Same ordering reason: these own /v1/teams/:teamId/mcp-servers* and
  // /v1/teams/:teamId/env-secrets* and must not be shadowed by workspaces'
  // broader team match.
  registerTeamMcp(router);
  // Owns /v1/teams/:teamId/capability-packs* and must precede workspaces.
  registerTeamCapabilityPacks(router);
  // Owns /v1/teams/:teamId/approval-* and must precede workspaces.
  registerApprovals(router);
  registerTeamEnvSecrets(router);
  // Same ordering reason: these own /v1/teams/:teamId/wecom/bot-leases* and
  // must precede workspaces' broader team match.
  registerWecomBotLeases(router);
  // Same ordering reason as every other team-scoped module here: this owns
  // /v1/teams/:teamId/knowledge-acl* and must precede workspaces' broader match.
  registerKnowledgeAcl(router);
  // Same ordering reason as knowledge-acl: this owns
  // /v1/teams/:teamId/document-libraries* and must precede workspaces' broader match.
  registerDocumentLibraries(router);
  // Owns /v1/teams/:teamId/documents* and must precede workspaces' broader match.
  registerTeamDocuments(router);
  registerDocumentTrash(router);
  // Owns /v1/teams/:teamId/wiki-maintainer* and must precede workspaces'
  // broader team route.
  registerWikiMaintainer(router);
  // Owns /v1/teams/:teamId/ui-templates* and must precede workspaces.
  registerUiTemplates(router);
  // Owns /v1/teams/:teamId/memories* and must precede workspaces' broader team route.
  registerMemories(router);
  // Org roles own /v1/teams/:teamId/roles* (OpenAPI listOrgRoles).
  registerOrgRoles(router);
  registerWorkspaces(router);
  registerSystem(router);
  registerActors(router);
  registerNotifications(router);
  registerIdeas(router);
  registerShortcuts(router);
  registerRuntime(router);
  registerAttachments(router);
  registerTelemetry(router);
  registerConfig(router);
  registerDirectory(router);
  registerSync(router);
}

export { registerAuth, registerTeams, registerSessions, registerApps, registerMessages, registerInvites, registerWorkspaces, registerSystem, registerActors, registerNotifications, registerIdeas, registerShortcuts, registerRuntime, registerAttachments, registerTelemetry, registerConfig, registerTeamSkills, registerMarketplace, registerTeamMcp, registerTeamEnvSecrets, registerMemories };