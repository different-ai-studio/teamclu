/**
 * Skill approvals — Cloud API client.
 *
 * Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §7–§8
 */

import type { CloudApiClient } from "@/lib/backend/cloud-api/http";

export interface ApprovalParamField {
  name: string;
  label: string;
  type: "string" | "integer";
  required?: boolean;
  pattern?: string;
  maxLength?: number;
}

export interface ApprovalRequestTemplate {
  method: "GET" | "POST" | "PUT" | "PATCH";
  path: string;
  body?: Record<string, string>;
  fields?: Record<string, string>;
}

export interface ApprovalConnection {
  id: string;
  name: string;
  baseUrl: string;
  /**
   * `forward`: the cloud keeps the business system's credential and sends the
   * request. `token`: it keeps none, signs who asked, and the agent's machine
   * sends. Absent from an older Cloud API, where every connection forwards.
   */
  mode?: "forward" | "token";
  /** Empty for a token connection. */
  authHeader: string;
  hasSecret: boolean;
  /** Agents may send write requests here; api rules decide which ones wait. */
  directCalls?: boolean;
  /** Token connections only. */
  signingKeyId?: string;
  /** Token connections only: PEM, handed to the business system. */
  signingPublicKey?: string;
  /** Token connections only: roles that approve what the business system holds back. */
  approverRoleIds?: string[];
  status: "active" | "inactive" | string;
  updatedAt: string | null;
}

export interface ApprovalConnectionWrite {
  name: string;
  baseUrl: string;
  /** Set when creating; it cannot change afterwards. */
  mode?: "forward" | "token";
  authHeader?: string;
  secret?: string;
  directCalls?: boolean;
  status?: "active" | "inactive";
}

export interface ApprovalMatch {
  method: "POST" | "PUT" | "PATCH" | "DELETE" | "*";
  path: string;
}

/** An api rule: write requests that match it wait for approval. */
export interface ApprovalRuleWrite {
  kind: "api";
  name: string;
  connectionId: string;
  match: ApprovalMatch;
  status?: "active" | "inactive";
}

export interface ApprovalAction {
  id: string;
  code: string;
  /** `api` is a rule and carries `match`. Absent from an older Cloud API. */
  kind?: "change" | "api";
  match?: ApprovalMatch;
  name: string;
  connectionId: string;
  params: ApprovalParamField[];
  readRequest: ApprovalRequestTemplate;
  writeRequest: ApprovalRequestTemplate;
  version: number;
  status: "active" | "inactive" | string;
  updatedAt: string | null;
  roles: { submit: string[]; approve: string[] };
}

export interface ApprovalActionWrite {
  name: string;
  connectionId: string;
  params: ApprovalParamField[];
  readRequest: ApprovalRequestTemplate;
  writeRequest: ApprovalRequestTemplate;
  status?: "active" | "inactive";
}

export interface ApprovalRequest {
  id: string;
  teamId: string;
  actionCode: string;
  actionName: string;
  status: string;
  params: Record<string, string | number>;
  /** Param name to label. Absent from a Cloud API older than this client. */
  paramLabels?: Record<string, string>;
  beforeValues: Record<string, unknown>;
  reason: string;
  requesterActorId: string | null;
  agentActorId: string | null;
  sessionId: string | null;
  decidedByActorId: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  executedAt: string | null;
  result: Record<string, unknown> | null;
  expiresAt: string;
  createdAt: string;
}

/** One read before saving: a saved connection, or one not stored yet. */
export interface ApprovalReadTest {
  connectionId?: string;
  connection?: ApprovalConnectionWrite;
  params: ApprovalParamField[];
  readRequest: ApprovalRequestTemplate;
  values: Record<string, string | number>;
}

export interface ApprovalReadTestResult {
  values: Record<string, unknown>;
  /** Where each field was found in the answer. */
  fields: Record<string, string>;
  missing: string[];
}

export interface ApprovalsBackend {
  listConnections(teamId: string): Promise<ApprovalConnection[]>;
  createConnection(teamId: string, input: ApprovalConnectionWrite): Promise<ApprovalConnection>;
  updateConnection(teamId: string, connectionId: string, input: ApprovalConnectionWrite): Promise<ApprovalConnection>;
  /** Token connections: a new key pair. The old public key stops verifying at once. */
  rotateConnectionKey(teamId: string, connectionId: string): Promise<ApprovalConnection>;
  /** Token connections: replaces the roles that may approve. */
  putConnectionApprovers(teamId: string, connectionId: string, roleIds: string[]): Promise<ApprovalConnection>;
  listActions(teamId: string): Promise<ApprovalAction[]>;
  testRead(teamId: string, input: ApprovalReadTest): Promise<ApprovalReadTestResult>;
  putAction(teamId: string, code: string, input: ApprovalActionWrite | ApprovalRuleWrite): Promise<ApprovalAction>;
  putActionRoles(teamId: string, code: string, roles: { submit: string[]; approve: string[] }): Promise<ApprovalAction>;
  submit(teamId: string, input: { action: string; params: Record<string, string | number>; reason?: string }): Promise<{ decision: string; request: ApprovalRequest }>;
  listRequests(teamId: string, view: "mine" | "to_approve"): Promise<ApprovalRequest[]>;
  getRequest(teamId: string, requestId: string): Promise<ApprovalRequest>;
  approve(teamId: string, requestId: string, note?: string): Promise<ApprovalRequest>;
  reject(teamId: string, requestId: string, note: string): Promise<ApprovalRequest>;
}

export function createApprovalsModule(client: CloudApiClient): ApprovalsBackend {
  const team = (teamId: string) => `/v1/teams/${encodeURIComponent(teamId)}`;
  return {
    async listConnections(teamId) {
      const out = await client.get<{ items: ApprovalConnection[] }>(`${team(teamId)}/approval-connections`);
      return out.items ?? [];
    },
    async createConnection(teamId, input) {
      return client.post<ApprovalConnection>(`${team(teamId)}/approval-connections`, input);
    },
    async updateConnection(teamId, connectionId, input) {
      return client.patch<ApprovalConnection>(
        `${team(teamId)}/approval-connections/${encodeURIComponent(connectionId)}`,
        input,
      );
    },
    async rotateConnectionKey(teamId, connectionId) {
      return client.post<ApprovalConnection>(
        `${team(teamId)}/approval-connections/${encodeURIComponent(connectionId)}/rotate-key`,
        {},
      );
    },
    async putConnectionApprovers(teamId, connectionId, roleIds) {
      return client.put<ApprovalConnection>(
        `${team(teamId)}/approval-connections/${encodeURIComponent(connectionId)}/approvers`,
        { roleIds },
      );
    },
    async listActions(teamId) {
      const out = await client.get<{ items: ApprovalAction[] }>(`${team(teamId)}/approval-actions`);
      return out.items ?? [];
    },
    async testRead(teamId, input) {
      return client.post<ApprovalReadTestResult>(`${team(teamId)}/approval-actions/test-read`, input);
    },
    async putAction(teamId, code, input) {
      return client.put<ApprovalAction>(`${team(teamId)}/approval-actions/${encodeURIComponent(code)}`, input);
    },
    async putActionRoles(teamId, code, roles) {
      return client.put<ApprovalAction>(
        `${team(teamId)}/approval-actions/${encodeURIComponent(code)}/roles`,
        roles,
      );
    },
    async submit(teamId, input) {
      return client.post(`${team(teamId)}/approval-requests`, input);
    },
    async listRequests(teamId, view) {
      const out = await client.get<{ items: ApprovalRequest[] }>(
        `${team(teamId)}/approval-requests?view=${encodeURIComponent(view)}`,
      );
      return out.items ?? [];
    },
    async getRequest(teamId, requestId) {
      return client.get(`${team(teamId)}/approval-requests/${encodeURIComponent(requestId)}`);
    },
    async approve(teamId, requestId, note) {
      return client.post(`${team(teamId)}/approval-requests/${encodeURIComponent(requestId)}/approve`, {
        note: note ?? "",
      });
    },
    async reject(teamId, requestId, note) {
      return client.post(`${team(teamId)}/approval-requests/${encodeURIComponent(requestId)}/reject`, { note });
    },
  };
}
