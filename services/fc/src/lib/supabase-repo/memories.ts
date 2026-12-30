import { ApiError } from "../http-utils.js";
import {
  AUTO_PROPOSE_COOLDOWN_MS,
  AUTO_PROPOSE_MIN_CONFIDENCE,
  AUTO_PROPOSE_SESSION_MAX_PENDING,
  CANDIDATE_TRIGGERS,
  compileCoreMemoryBlock,
  DEFAULT_CORE_TOKEN_BUDGET,
  estimateTokens,
  inspectAndRedactMemoryContent,
  MEMORY_CATEGORIES,
  MEMORY_SCOPES,
  MEMORY_STATUSES,
  rankSimilarMemories,
  scoreMemoryRecall,
  type CandidateTriggerSource,
  type MemoryCategory,
  type MemoryScope,
  type MemoryStatus,
} from "../memory-guardrails.js";

export interface CallerActor {
  id: string;
  actorType: string | null;
}

export interface MemoriesRepoHost {
  supabase: any;
  serviceRoleClient: (what: string) => Promise<any>;
  resolveCallerActorForTeam: (teamId: string) => Promise<CallerActor | null>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: unknown, field: string): string {
  const s = String(value ?? "").trim();
  if (!UUID_RE.test(s)) {
    throw new ApiError(400, "validation_failed", `${field} must be a valid UUID`);
  }
  return s;
}

function optionalUuid(value: unknown, field: string): string | null {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  return assertUuid(value, field);
}

function parseScope(value: unknown, fallback: MemoryScope = "team"): MemoryScope {
  const s = String(value ?? fallback).trim() as MemoryScope;
  if (!MEMORY_SCOPES.has(s)) {
    throw new ApiError(400, "validation_failed", `invalid scope: ${s}`);
  }
  if (s === "role") {
    throw new ApiError(400, "validation_failed", "role scope is reserved for future release");
  }
  return s;
}

function parseCategory(value: unknown, fallback: MemoryCategory = "context"): MemoryCategory {
  const s = String(value ?? fallback).trim() as MemoryCategory;
  if (!MEMORY_CATEGORIES.has(s)) {
    throw new ApiError(400, "validation_failed", `invalid category: ${s}`);
  }
  return s;
}

function parseTrigger(value: unknown, fallback: CandidateTriggerSource = "explicit"): CandidateTriggerSource {
  const s = String(value ?? fallback).trim() as CandidateTriggerSource;
  if (!CANDIDATE_TRIGGERS.has(s)) {
    throw new ApiError(400, "validation_failed", `invalid triggerSource: ${s}`);
  }
  return s;
}

function isHumanActor(actor: CallerActor): boolean {
  return actor.actorType !== "agent";
}

function mapMemoryRow(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    teamId: row.team_id,
    scope: row.scope as MemoryScope,
    scopeTargetId: row.scope_target_id ?? null,
    category: row.category as MemoryCategory,
    content: row.content,
    status: row.status as MemoryStatus,
    pinned: Boolean(row.pinned),
    validFrom: row.valid_from,
    validUntil: row.valid_until ?? null,
    supersededById: row.superseded_by_id ?? null,
    provenance: {
      sourceSessionId: row.source_session_id ?? null,
      sourceMessageId: row.source_message_id ?? null,
      evidenceQuote: row.evidence_quote ?? null,
      proposedByActorId: row.proposed_by_actor_id,
      confirmedByActorId: row.confirmed_by_actor_id ?? null,
    },
    stats: {
      hitCount: Number(row.hit_count ?? 0),
      lastUsedAt: row.last_used_at ?? null,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCandidateRow(row: any, supersededItem: any = null) {
  if (!row) return null;
  return {
    id: row.id,
    teamId: row.team_id,
    sessionId: row.session_id ?? null,
    messageId: row.message_id ?? null,
    triggerSource: row.trigger_source as CandidateTriggerSource,
    scope: row.scope as MemoryScope,
    scopeTargetId: row.scope_target_id ?? null,
    category: row.category as MemoryCategory,
    content: row.content,
    evidenceQuote: row.evidence_quote ?? null,
    confidence: row.confidence == null ? null : Number(row.confidence),
    suggestedSupersedeId: row.suggested_supersede_id ?? null,
    suggestedSupersede: supersededItem ? mapMemoryRow(supersededItem) : null,
    redactionWarnings: Array.isArray(row.redaction_warnings) ? row.redaction_warnings : [],
    status: row.status,
    proposedByActorId: row.proposed_by_actor_id,
    reviewedByActorId: row.reviewed_by_actor_id ?? null,
    committedMemoryId: row.committed_memory_id ?? null,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function makeMemoriesRepo(host: MemoriesRepoHost) {
  async function requireTeamActor(teamId: string): Promise<CallerActor> {
    assertUuid(teamId, "teamId");
    const actor = await host.resolveCallerActorForTeam(teamId);
    if (!actor) {
      throw new ApiError(403, "forbidden", "not a member of this team");
    }
    return actor;
  }

  async function requireHumanActor(teamId: string): Promise<CallerActor> {
    const actor = await requireTeamActor(teamId);
    if (!isHumanActor(actor)) {
      throw new ApiError(
        403,
        "agent_forbidden",
        "只有真人团队成员可以确认、编辑或归档团队记忆",
      );
    }
    return actor;
  }

  async function loadVisibleActiveMemories(
    db: any,
    teamId: string,
    opts: { includeTeam: boolean; personalOwnerActorId: string | null },
  ): Promise<any[]> {
    const rows: any[] = [];
    if (opts.includeTeam) {
      const { data, error } = await db
        .from("team_memories")
        .select("*")
        .eq("team_id", teamId)
        .eq("scope", "team")
        .eq("status", "active");
      if (error) throw error;
      if (Array.isArray(data)) rows.push(...data);
    }
    if (opts.personalOwnerActorId) {
      const { data, error } = await db
        .from("team_memories")
        .select("*")
        .eq("team_id", teamId)
        .eq("scope", "personal")
        .eq("scope_target_id", opts.personalOwnerActorId)
        .eq("status", "active");
      if (error) throw error;
      if (Array.isArray(data)) rows.push(...data);
    }
    return rows;
  }

  async function isSingleHumanSession(
    db: any,
    teamId: string,
    sessionId: string,
  ): Promise<{ allowed: boolean; humanCount: number; humanActorIds: string[]; isCron: boolean }> {
    const { data: session, error: sessionErr } = await db
      .from("sessions")
      .select("id, team_id, source")
      .eq("id", sessionId)
      .maybeSingle();
    if (sessionErr) throw sessionErr;
    if (!session || session.team_id !== teamId) {
      throw new ApiError(404, "not_found", "session not found in team");
    }
    const isCron = String(session.source ?? "").toLowerCase() === "cron";

    const { data: participants, error: partErr } = await db
      .from("session_participants")
      .select("actor_id")
      .eq("session_id", sessionId);
    if (partErr) throw partErr;

    const actorIds = (participants ?? []).map((p: any) => p.actor_id).filter(Boolean);
    if (actorIds.length === 0) {
      return { allowed: false, humanCount: 0, humanActorIds: [], isCron };
    }
    const { data: actors, error: actorsErr } = await db
      .from("actors")
      .select("id, actor_type")
      .in("id", actorIds);
    if (actorsErr) throw actorsErr;

    const humanActorIds = (actors ?? [])
      .filter((a: any) => a.actor_type !== "agent")
      .map((a: any) => a.id);

    return {
      allowed: !isCron && humanActorIds.length === 1,
      humanCount: humanActorIds.length,
      humanActorIds,
      isCron,
    };
  }

  return {
    async proposeTeamMemory(teamId: string, body: any) {
      const caller = await requireTeamActor(teamId);
      const db = await host.serviceRoleClient("proposeTeamMemory");

      const triggerSource = parseTrigger(body?.triggerSource, "explicit");
      const scope = parseScope(body?.scope, "team");
      const category = parseCategory(body?.category, "context");
      const sessionId = optionalUuid(body?.sessionId, "sessionId");
      const messageId = optionalUuid(body?.messageId, "messageId");
      const evidenceQuote =
        body?.evidenceQuote != null ? String(body.evidenceQuote).trim().slice(0, 300) || null : null;
      const confidence =
        body?.confidence == null ? null : Number(body.confidence);

      const isAutoTrigger =
        triggerSource === "correction_agent" ||
        triggerSource === "correction_feedback" ||
        triggerSource === "dreaming";

      if (isAutoTrigger) {
        if (body?.reusable === false) {
          return { action: "noop", reason: "not_reusable", candidate: null, similarMemories: [] };
        }
        if (confidence !== null && (!Number.isFinite(confidence) || confidence < AUTO_PROPOSE_MIN_CONFIDENCE)) {
          return { action: "noop", reason: "low_confidence", candidate: null, similarMemories: [] };
        }
      }

      const inspected = inspectAndRedactMemoryContent(body?.content, {
        triggerSource,
        strictAutoCheck: isAutoTrigger,
      });

      // Enforce per-session cooldown & pending cap for automatic extractions.
      if (isAutoTrigger && sessionId) {
        const { data: existingPending, error: pendingErr } = await db
          .from("team_memory_candidates")
          .select("id, created_at, trigger_source")
          .eq("team_id", teamId)
          .eq("session_id", sessionId)
          .eq("status", "pending");
        if (pendingErr) throw pendingErr;

        const autoPending = (existingPending ?? []).filter(
          (c: any) => c.trigger_source !== "explicit" && c.trigger_source !== "manual_message",
        );
        if (autoPending.length >= AUTO_PROPOSE_SESSION_MAX_PENDING) {
          return { action: "noop", reason: "session_pending_limit", candidate: null, similarMemories: [] };
        }
        const cutoff = Date.now() - AUTO_PROPOSE_COOLDOWN_MS;
        const hasRecent = autoPending.some(
          (c: any) => new Date(c.created_at).getTime() >= cutoff,
        );
        if (hasRecent) {
          return { action: "noop", reason: "cooldown_active", candidate: null, similarMemories: [] };
        }
      }

      const scopeTargetId = scope === "personal" ? caller.id : null;

      const existingRows = await loadVisibleActiveMemories(db, teamId, {
        includeTeam: scope === "team",
        personalOwnerActorId: scope === "personal" ? caller.id : null,
      });

      const similar = rankSimilarMemories(
        inspected.content,
        existingRows.map((r: any) => ({
          id: r.id,
          content: r.content,
          category: r.category,
          scope: r.scope,
          updatedAt: r.updated_at,
        })),
        3,
      );

      const topMatch = similar[0] ?? null;
      if (topMatch && topMatch.similarity >= 0.88) {
        return {
          action: "noop",
          reason: "duplicate",
          matchedMemoryId: topMatch.id,
          candidate: null,
          similarMemories: similar,
        };
      }

      const suggestedSupersedeId =
        optionalUuid(body?.suggestedSupersedeId, "suggestedSupersedeId") ??
        (topMatch && topMatch.similarity >= 0.42 ? topMatch.id : null);

      // Personal scope with explicit autoApprove=true (and human caller, no redaction warnings) may commit directly.
      if (
        scope === "personal" &&
        body?.autoApprove === true &&
        isHumanActor(caller) &&
        inspected.warnings.length === 0 &&
        !suggestedSupersedeId
      ) {
        const { data: inserted, error: insErr } = await db
          .from("team_memories")
          .insert({
            team_id: teamId,
            scope: "personal",
            scope_target_id: caller.id,
            category,
            content: inspected.content,
            status: "active",
            pinned: Boolean(body?.pinned),
            source_session_id: sessionId,
            source_message_id: messageId,
            evidence_quote: evidenceQuote,
            proposed_by_actor_id: caller.id,
            confirmed_by_actor_id: caller.id,
          })
          .select("*")
          .single();
        if (insErr) throw insErr;
        return {
          action: "committed",
          memory: mapMemoryRow(inserted),
          candidate: null,
          similarMemories: similar,
        };
      }

      const { data: candidate, error: candErr } = await db
        .from("team_memory_candidates")
        .insert({
          team_id: teamId,
          session_id: sessionId,
          message_id: messageId,
          trigger_source: triggerSource,
          scope,
          scope_target_id: scopeTargetId,
          category,
          content: inspected.content,
          evidence_quote: evidenceQuote,
          confidence,
          suggested_supersede_id: suggestedSupersedeId,
          redaction_warnings: inspected.warnings,
          status: "pending",
          proposed_by_actor_id: caller.id,
        })
        .select("*")
        .single();
      if (candErr) throw candErr;

      const supersededRow = suggestedSupersedeId
        ? existingRows.find((r: any) => r.id === suggestedSupersedeId) ?? null
        : null;

      return {
        action: suggestedSupersedeId ? "candidate_update" : "candidate_created",
        candidate: mapCandidateRow(candidate, supersededRow),
        similarMemories: similar,
      };
    },

    async listTeamMemoryCandidates(
      teamId: string,
      query: { sessionId?: string | null; status?: string | null } = {},
    ) {
      const caller = await requireTeamActor(teamId);
      const db = await host.serviceRoleClient("listTeamMemoryCandidates");

      const status = String(query.status ?? "pending").trim() || "pending";
      const sessionId = optionalUuid(query.sessionId, "sessionId");

      let q = db
        .from("team_memory_candidates")
        .select("*")
        .eq("team_id", teamId)
        .eq("status", status)
        .order("created_at", { ascending: false })
        .limit(50);

      if (sessionId) {
        q = q.eq("session_id", sessionId);
      }

      const { data, error } = await q;
      if (error) throw error;

      const visible = (data ?? []).filter(
        (c: any) => c.scope === "team" || (c.scope === "personal" && c.scope_target_id === caller.id),
      );

      const supersedeIds = Array.from(
        new Set(visible.map((c: any) => c.suggested_supersede_id).filter(Boolean)),
      );
      const supersedeById = new Map<string, any>();
      if (supersedeIds.length > 0) {
        const { data: supRows, error: supErr } = await db
          .from("team_memories")
          .select("*")
          .in("id", supersedeIds);
        if (supErr) throw supErr;
        for (const r of supRows ?? []) supersedeById.set(r.id, r);
      }

      return {
        candidates: visible.map((c: any) =>
          mapCandidateRow(c, c.suggested_supersede_id ? supersedeById.get(c.suggested_supersede_id) : null),
        ),
      };
    },

    async approveTeamMemoryCandidate(teamId: string, candidateId: string, body: any = {}) {
      assertUuid(candidateId, "candidateId");
      const caller = await requireHumanActor(teamId);
      const db = await host.serviceRoleClient("approveTeamMemoryCandidate");

      const { data: candidate, error: loadErr } = await db
        .from("team_memory_candidates")
        .select("*")
        .eq("id", candidateId)
        .eq("team_id", teamId)
        .maybeSingle();
      if (loadErr) throw loadErr;
      if (!candidate) throw new ApiError(404, "not_found", "memory candidate not found");
      if (candidate.status !== "pending") {
        throw new ApiError(409, "conflict", `candidate is already ${candidate.status}`);
      }
      if (candidate.scope === "personal" && candidate.scope_target_id !== caller.id) {
        throw new ApiError(403, "forbidden", "cannot approve another member's personal memory candidate");
      }

      const finalScope = parseScope(body?.scope ?? candidate.scope, candidate.scope);
      const finalCategory = parseCategory(body?.category ?? candidate.category, candidate.category);
      const finalScopeTargetId = finalScope === "personal" ? caller.id : null;
      const inspected = inspectAndRedactMemoryContent(body?.content ?? candidate.content, {
        strictAutoCheck: false,
      });

      const supersedeMemoryId =
        body?.supersedeMemoryId === null
          ? null
          : optionalUuid(body?.supersedeMemoryId, "supersedeMemoryId") ??
            (body?.keepAsNew === true ? null : candidate.suggested_supersede_id ?? null);

      const { data: created, error: createErr } = await db
        .from("team_memories")
        .insert({
          team_id: teamId,
          scope: finalScope,
          scope_target_id: finalScopeTargetId,
          category: finalCategory,
          content: inspected.content,
          status: "active",
          pinned: Boolean(body?.pinned),
          source_session_id: candidate.session_id ?? null,
          source_message_id: candidate.message_id ?? null,
          evidence_quote: candidate.evidence_quote ?? null,
          proposed_by_actor_id: candidate.proposed_by_actor_id,
          confirmed_by_actor_id: caller.id,
        })
        .select("*")
        .single();
      if (createErr) throw createErr;

      let supersededMemory: any = null;
      if (supersedeMemoryId) {
        const { data: oldRow, error: oldErr } = await db
          .from("team_memories")
          .update({
            status: "superseded",
            valid_until: new Date().toISOString(),
            superseded_by_id: created.id,
            pinned: false,
          })
          .eq("id", supersedeMemoryId)
          .eq("team_id", teamId)
          .select("*")
          .maybeSingle();
        if (oldErr) throw oldErr;
        supersededMemory = oldRow ?? null;
      }

      const { error: candUpdErr } = await db
        .from("team_memory_candidates")
        .update({
          status: "approved",
          reviewed_by_actor_id: caller.id,
          committed_memory_id: created.id,
          content: inspected.content,
          scope: finalScope,
          scope_target_id: finalScopeTargetId,
          category: finalCategory,
        })
        .eq("id", candidateId)
        .eq("team_id", teamId);
      if (candUpdErr) throw candUpdErr;

      return {
        memory: mapMemoryRow(created),
        supersededMemory: supersededMemory ? mapMemoryRow(supersededMemory) : null,
      };
    },

    async rejectTeamMemoryCandidate(teamId: string, candidateId: string) {
      assertUuid(candidateId, "candidateId");
      const caller = await requireHumanActor(teamId);
      const db = await host.serviceRoleClient("rejectTeamMemoryCandidate");

      const { data: candidate, error: loadErr } = await db
        .from("team_memory_candidates")
        .select("*")
        .eq("id", candidateId)
        .eq("team_id", teamId)
        .maybeSingle();
      if (loadErr) throw loadErr;
      if (!candidate) throw new ApiError(404, "not_found", "memory candidate not found");
      if (candidate.scope === "personal" && candidate.scope_target_id !== caller.id) {
        throw new ApiError(403, "forbidden", "cannot reject another member's personal memory candidate");
      }

      const { error: updErr } = await db
        .from("team_memory_candidates")
        .update({
          status: "rejected",
          reviewed_by_actor_id: caller.id,
        })
        .eq("id", candidateId)
        .eq("team_id", teamId);
      if (updErr) throw updErr;

      return { ok: true, id: candidateId, status: "rejected" };
    },

    async getTeamCoreMemory(
      teamId: string,
      query: { maxTokens?: number; includePersonal?: boolean; ifNoneMatch?: string | null } = {},
    ) {
      const caller = await requireTeamActor(teamId);
      const db = await host.serviceRoleClient("getTeamCoreMemory");

      const includePersonal = query.includePersonal === true && isHumanActor(caller);
      const rows = await loadVisibleActiveMemories(db, teamId, {
        includeTeam: true,
        personalOwnerActorId: includePersonal ? caller.id : null,
      });

      const compiled = compileCoreMemoryBlock(
        rows.map((r: any) => ({
          id: r.id,
          scope: r.scope,
          category: r.category,
          content: r.content,
          pinned: Boolean(r.pinned),
          hitCount: Number(r.hit_count ?? 0),
          updatedAt: r.updated_at,
        })),
        { maxTokens: query.maxTokens ?? DEFAULT_CORE_TOKEN_BUDGET },
      );

      const notModified = Boolean(
        query.ifNoneMatch && query.ifNoneMatch.trim() === compiled.etag,
      );

      const includedSet = new Set(compiled.includedIds);
      const includedItems = rows
        .filter((r: any) => includedSet.has(r.id))
        .map(mapMemoryRow);

      return {
        notModified,
        etag: compiled.etag,
        body: {
          teamId,
          etag: compiled.etag,
          text: compiled.text,
          tokenCount: compiled.tokenCount,
          pinnedTokenUsage: compiled.pinnedTokenUsage,
          tokenBudget: compiled.tokenBudget,
          totalActiveCount: compiled.totalActiveCount,
          items: includedItems,
        },
      };
    },

    async recallTeamMemories(teamId: string, body: any) {
      const caller = await requireTeamActor(teamId);
      const db = await host.serviceRoleClient("recallTeamMemories");

      const queryText = String(body?.query ?? "").trim();
      if (!queryText) {
        throw new ApiError(400, "validation_failed", "query is required");
      }

      const sessionId = optionalUuid(body?.sessionId, "sessionId");
      const limit = Math.max(1, Math.min(16, Number(body?.limit ?? 8) || 8));
      const maxTokens = Math.max(200, Math.min(6000, Number(body?.maxTokens ?? 2000) || 2000));
      const categoriesFilter = Array.isArray(body?.categories)
        ? new Set(body.categories.map((c: unknown) => parseCategory(c)))
        : null;

      // Privacy boundary: personal memories are ONLY included in verified single-human sessions
      // owned by that human (or direct human calls without a multi-human session).
      let personalOwnerActorId: string | null = null;
      if (sessionId) {
        const sessionCheck = await isSingleHumanSession(db, teamId, sessionId);
        if (sessionCheck.allowed && sessionCheck.humanActorIds.length === 1) {
          const soleHuman = sessionCheck.humanActorIds[0];
          // Both the human themselves and their session agent may read the sole human's personal memory,
          // NEVER in a multi-human or cron session.
          personalOwnerActorId = soleHuman;
        }
      } else if (isHumanActor(caller)) {
        personalOwnerActorId = caller.id;
      }

      const rows = await loadVisibleActiveMemories(db, teamId, {
        includeTeam: true,
        personalOwnerActorId,
      });

      const scored = rows
        .filter((r: any) => !categoriesFilter || categoriesFilter.has(r.category))
        .map((r: any) => ({
          row: r,
          score: scoreMemoryRecall(queryText, {
            content: r.content,
            category: r.category,
            pinned: Boolean(r.pinned),
            hitCount: Number(r.hit_count ?? 0),
          }),
        }))
        .filter((entry) => entry.score >= 0.15)
        .sort((a, b) => b.score - a.score);

      const hits: any[] = [];
      let usedTokens = 0;
      for (const entry of scored) {
        if (hits.length >= limit) break;
        const itemTokens = estimateTokens(entry.row.content);
        if (usedTokens + itemTokens > maxTokens && hits.length > 0) break;
        usedTokens += itemTokens;
        hits.push({
          ...mapMemoryRow(entry.row),
          score: entry.score,
        });
      }

      return {
        query: queryText,
        personalIncluded: personalOwnerActorId !== null,
        tokenCount: usedTokens,
        hits,
      };
    },

    async recordTeamMemoryCitations(teamId: string, body: any) {
      await requireTeamActor(teamId);
      const db = await host.serviceRoleClient("recordTeamMemoryCitations");

      const rawIds = Array.isArray(body?.memoryIds) ? body.memoryIds : [];
      const memoryIds = Array.from(
        new Set(rawIds.map((id: unknown) => assertUuid(id, "memoryIds[]"))),
      ).slice(0, 32);

      if (memoryIds.length === 0) {
        return { ok: true, updated: 0 };
      }

      const nowIso = new Date().toISOString();
      const { data: rows, error: loadErr } = await db
        .from("team_memories")
        .select("id, hit_count")
        .eq("team_id", teamId)
        .in("id", memoryIds);
      if (loadErr) throw loadErr;

      let updated = 0;
      for (const row of rows ?? []) {
        const { error: updErr } = await db
          .from("team_memories")
          .update({
            hit_count: Number(row.hit_count ?? 0) + 1,
            last_used_at: nowIso,
          })
          .eq("id", row.id)
          .eq("team_id", teamId);
        if (updErr) throw updErr;
        updated += 1;
      }

      return { ok: true, updated };
    },

    async listTeamMemories(
      teamId: string,
      query: {
        scope?: string | null;
        category?: string | null;
        status?: string | null;
        pinned?: string | null;
        q?: string | null;
        limit?: number;
      } = {},
    ) {
      const caller = await requireTeamActor(teamId);
      const db = await host.serviceRoleClient("listTeamMemories");

      const status = query.status ? String(query.status).trim() : "active";
      if (status !== "all" && !MEMORY_STATUSES.has(status as MemoryStatus)) {
        throw new ApiError(400, "validation_failed", `invalid status: ${status}`);
      }
      const scopeFilter = query.scope ? parseScope(query.scope) : null;
      const categoryFilter = query.category ? parseCategory(query.category) : null;
      const pinnedFilter =
        query.pinned === "true" ? true : query.pinned === "false" ? false : null;
      const searchText = String(query.q ?? "").trim().toLowerCase();
      const limit = Math.max(1, Math.min(200, Number(query.limit ?? 100) || 100));

      let req = db
        .from("team_memories")
        .select("*")
        .eq("team_id", teamId)
        .order("pinned", { ascending: false })
        .order("updated_at", { ascending: false })
        .limit(limit);

      if (status !== "all") req = req.eq("status", status);
      if (scopeFilter) req = req.eq("scope", scopeFilter);
      if (categoryFilter) req = req.eq("category", categoryFilter);
      if (pinnedFilter !== null) req = req.eq("pinned", pinnedFilter);

      const { data, error } = await req;
      if (error) throw error;

      let rows = (data ?? []).filter(
        (r: any) => r.scope === "team" || (r.scope === "personal" && r.scope_target_id === caller.id),
      );

      if (searchText) {
        rows = rows.filter((r: any) => {
          const text = String(r.content ?? "").toLowerCase();
          return (
            text.includes(searchText) ||
            scoreMemoryRecall(searchText, { content: r.content, category: r.category }) >= 0.25
          );
        });
      }

      const activeForBudget = rows.filter((r: any) => r.status === "active");
      const coreStats = compileCoreMemoryBlock(
        activeForBudget.map((r: any) => ({
          id: r.id,
          scope: r.scope,
          category: r.category,
          content: r.content,
          pinned: Boolean(r.pinned),
          hitCount: Number(r.hit_count ?? 0),
          updatedAt: r.updated_at,
        })),
      );

      return {
        items: rows.map(mapMemoryRow),
        coreBudget: {
          pinnedTokenUsage: coreStats.pinnedTokenUsage,
          tokenCount: coreStats.tokenCount,
          tokenBudget: coreStats.tokenBudget,
          etag: coreStats.etag,
        },
      };
    },

    async getTeamMemory(teamId: string, memoryId: string) {
      assertUuid(memoryId, "memoryId");
      const caller = await requireTeamActor(teamId);
      const db = await host.serviceRoleClient("getTeamMemory");

      const { data: row, error } = await db
        .from("team_memories")
        .select("*")
        .eq("id", memoryId)
        .eq("team_id", teamId)
        .maybeSingle();
      if (error) throw error;
      if (!row) throw new ApiError(404, "not_found", "memory not found");
      if (row.scope === "personal" && row.scope_target_id !== caller.id) {
        throw new ApiError(404, "not_found", "memory not found");
      }

      // Load predecessor(s) that this memory superseded, and successor if superseded.
      const [{ data: replacedRows, error: repErr }, { data: successorRow, error: sucErr }] =
        await Promise.all([
          db
            .from("team_memories")
            .select("*")
            .eq("team_id", teamId)
            .eq("superseded_by_id", memoryId),
          row.superseded_by_id
            ? db
                .from("team_memories")
                .select("*")
                .eq("team_id", teamId)
                .eq("id", row.superseded_by_id)
                .maybeSingle()
            : Promise.resolve({ data: null, error: null }),
        ]);
      if (repErr) throw repErr;
      if (sucErr) throw sucErr;

      return {
        memory: mapMemoryRow(row),
        replaces: (replacedRows ?? []).map(mapMemoryRow),
        supersededBy: successorRow ? mapMemoryRow(successorRow) : null,
      };
    },

    async patchTeamMemory(teamId: string, memoryId: string, body: any = {}) {
      assertUuid(memoryId, "memoryId");
      const caller = await requireHumanActor(teamId);
      const db = await host.serviceRoleClient("patchTeamMemory");

      const { data: existing, error: loadErr } = await db
        .from("team_memories")
        .select("*")
        .eq("id", memoryId)
        .eq("team_id", teamId)
        .maybeSingle();
      if (loadErr) throw loadErr;
      if (!existing) throw new ApiError(404, "not_found", "memory not found");
      if (existing.scope === "personal" && existing.scope_target_id !== caller.id) {
        throw new ApiError(403, "forbidden", "cannot edit another member's personal memory");
      }

      const patch: Record<string, unknown> = {};
      if (body.content !== undefined) {
        const inspected = inspectAndRedactMemoryContent(body.content, { strictAutoCheck: false });
        patch.content = inspected.content;
      }
      if (body.category !== undefined) {
        patch.category = parseCategory(body.category);
      }
      if (body.scope !== undefined) {
        const nextScope = parseScope(body.scope);
        patch.scope = nextScope;
        patch.scope_target_id = nextScope === "personal" ? caller.id : null;
      }
      if (body.pinned !== undefined) {
        patch.pinned = Boolean(body.pinned);
      }
      if (body.status !== undefined) {
        const nextStatus = String(body.status).trim() as MemoryStatus;
        if (!MEMORY_STATUSES.has(nextStatus)) {
          throw new ApiError(400, "validation_failed", `invalid status: ${nextStatus}`);
        }
        patch.status = nextStatus;
        if (nextStatus === "active") {
          patch.valid_until = null;
          patch.superseded_by_id = null;
        } else if (nextStatus === "archived") {
          patch.pinned = false;
          patch.valid_until = new Date().toISOString();
        }
      }

      if (Object.keys(patch).length === 0) {
        return { memory: mapMemoryRow(existing) };
      }

      const { data: updated, error: updErr } = await db
        .from("team_memories")
        .update(patch)
        .eq("id", memoryId)
        .eq("team_id", teamId)
        .select("*")
        .single();
      if (updErr) throw updErr;

      return { memory: mapMemoryRow(updated) };
    },

    async archiveTeamMemory(teamId: string, memoryId: string) {
      assertUuid(memoryId, "memoryId");
      const caller = await requireHumanActor(teamId);
      const db = await host.serviceRoleClient("archiveTeamMemory");

      const { data: existing, error: loadErr } = await db
        .from("team_memories")
        .select("*")
        .eq("id", memoryId)
        .eq("team_id", teamId)
        .maybeSingle();
      if (loadErr) throw loadErr;
      if (!existing) throw new ApiError(404, "not_found", "memory not found");
      if (existing.scope === "personal" && existing.scope_target_id !== caller.id) {
        throw new ApiError(403, "forbidden", "cannot archive another member's personal memory");
      }

      const { data: updated, error: updErr } = await db
        .from("team_memories")
        .update({
          status: "archived",
          pinned: false,
          valid_until: new Date().toISOString(),
        })
        .eq("id", memoryId)
        .eq("team_id", teamId)
        .select("*")
        .single();
      if (updErr) throw updErr;

      return { ok: true, memory: mapMemoryRow(updated) };
    },

    /** Direct human creation (used by "+ 新建" in the memory panel). */
    async createTeamMemory(teamId: string, body: any) {
      const caller = await requireHumanActor(teamId);
      const db = await host.serviceRoleClient("createTeamMemory");

      const scope = parseScope(body?.scope, "team");
      const category = parseCategory(body?.category, "rule");
      const inspected = inspectAndRedactMemoryContent(body?.content, { strictAutoCheck: false });

      const { data: created, error } = await db
        .from("team_memories")
        .insert({
          team_id: teamId,
          scope,
          scope_target_id: scope === "personal" ? caller.id : null,
          category,
          content: inspected.content,
          status: "active",
          pinned: Boolean(body?.pinned),
          source_session_id: optionalUuid(body?.sourceSessionId, "sourceSessionId"),
          source_message_id: optionalUuid(body?.sourceMessageId, "sourceMessageId"),
          proposed_by_actor_id: caller.id,
          confirmed_by_actor_id: caller.id,
        })
        .select("*")
        .single();
      if (error) throw error;

      return {
        memory: mapMemoryRow(created),
        redactionWarnings: inspected.warnings,
      };
    },
  };
}
