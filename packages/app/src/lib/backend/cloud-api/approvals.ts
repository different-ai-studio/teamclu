/**
 * Approvals — Cloud API client.
 *
 * Design: docs/specs/2026-12-31-approval-token-connections.md
 */

import type { CloudApiClient } from "@/lib/backend/cloud-api/http";

/** How a connection's tokens name the requester and the approver. */
export type ApprovalIdentityMode = "email" | "user_id";

/**
 * A business system agents write to. The cloud keeps no credential for it: it
 * signs who asked, and the agent's machine sends the request.
 */
export interface ApprovalConnection {
  id: string;
  name: string;
  baseUrl: string;
  /** Absent from a Cloud API older than the choice, which always uses email. */
  identityMode?: ApprovalIdentityMode;
  status: "active" | "inactive" | string;
  updatedAt: string | null;
  signingKeyId: string;
  /** PEM, handed to the business system. */
  signingPublicKey: string;
  /** Roles that approve what the business system holds back. */
  approverRoleIds: string[];
}

export interface ApprovalConnectionWrite {
  name: string;
  baseUrl: string;
  status?: "active" | "inactive";
  /** Omitted: email for a new connection, unchanged for an existing one. */
  identityMode?: ApprovalIdentityMode;
}

export interface ApprovalRequest {
  id: string;
  teamId: string;
  actionCode: string;
  actionName: string;
  status: string;
  /** The request waiting to be sent: `request` (method and path) and, when there is one, `body`. */
  params: Record<string, string | number>;
  /** Param name to label. */
  paramLabels?: Record<string, string>;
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

export interface ApprovalsBackend {
  listConnections(teamId: string): Promise<ApprovalConnection[]>;
  createConnection(teamId: string, input: ApprovalConnectionWrite): Promise<ApprovalConnection>;
  updateConnection(teamId: string, connectionId: string, input: ApprovalConnectionWrite): Promise<ApprovalConnection>;
  /** A new key pair. The old public key stops verifying at once. */
  rotateConnectionKey(teamId: string, connectionId: string): Promise<ApprovalConnection>;
  /** Replaces the roles that may approve. */
  putConnectionApprovers(teamId: string, connectionId: string, roleIds: string[]): Promise<ApprovalConnection>;
  listRequests(teamId: string, view: "mine" | "to_approve"): Promise<ApprovalRequest[]>;
  getRequest(teamId: string, requestId: string): Promise<ApprovalRequest>;
  /** Answers with status `approved`: the agent's machine sends the request afterwards. */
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
