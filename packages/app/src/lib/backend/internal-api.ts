export type Page<T> = { items: T[]; nextCursor: string | null }
type Route = { method: string; path: string }
export type CatalogItem = Route & {
  id: string
  appId: string
  appEnvironmentId?: string | null
  appName: string
  operationId: string | null
  version: number
  summary: string | null
  tags: string[]
  deploymentState: 'current' | 'stale' | 'unknown'
}
export type CatalogDetail = CatalogItem & {
  description: string | null
  parameters: unknown[]
  requestBody: unknown
  responses: unknown
}
type DocumentVersion = { documentId: string; version: number; digest: string; baseVersion: number }
export type Change = Route & {
  id: string
  change: string
  affectedCallerCount: number
  retirementPreview?: string
  callerAppIds?: string[]
}
export type DocumentDiff = DocumentVersion & { changes: Change[] }
type Publication = {
  appEnvironmentId?: string
  expectedVersion: number
  digest: string
  confirmTeamVisibility: true
  compatibilityPolicy: string
  migrationNotes: string
  retirementPreviews?: Record<string, string>
}
type Binding = { operationId: string; bindingVersion: number; routeVersion: number; state: string }
type OwnAccess = Binding & { granted: boolean }
type Receipt = {
  desiredGeneration?: number | null
  appliedGeneration?: number | null
  preparationState?: string | null
}
type Preview = Binding & Receipt & { bound: boolean; callerAppIds: string[]; enabled: boolean }
export type Diagnosis = Receipt &
  Route & {
    operationId: string
    desired: boolean
    effective: boolean | null
    reason: string
    waitingDeployment: 'caller' | 'provider' | 'both' | null
    publicationState?: 'pending' | 'retrying' | 'confirmed' | 'failed' | 'unknown'
    dataPlaneState?: 'unknown'
    observedAt?: string | null
    guardStatus?: 'unverified' | 'probe_passed' | 'risk_accepted' | null
    lastProbeAt: null
    guardVerified: null
    invokeEnabled: false
  }
export type AccessRequest = {
  id: string
  callerAppId: string
  targetAppId: string
  purpose: string
  version: number
  previewToken?: string
  status: string
  createdAt: string
  items: (Route & { operationId: string; documentVersion: number; status: string; unavailable?: boolean })[]
}
export type Confirmation = {
  id: string
  teamId: string
  appId: string
  agentUserId: string
  reviewerUserId: string
  action: 'publish' | 'bind' | 'grant' | 'revoke' | 'withdraw' | 'retire' | 'create' | 'decision' | 'cancel'
  status: string
  expiresAt: string
  digest: string
  input: {
    documentId?: string
    expectedVersion?: number
    digest?: string
    purpose?: string
    approvedOperationIds?: string[]
    compatibilityPolicy?: string
    migrationNotes?: string
  }
  preview: {
    targetAppId: string
    callerAppId?: string | null
    publishedVersion: number
    deployment: {
      appId: string
      role: 'provider' | 'caller'
      state:
        | 'not_enrolled'
        | 'provisioning_key'
        | 'waiting_projection'
        | 'waiting_deploy'
        | 'verifying'
        | 'ready'
        | 'failed'
        | 'suspended'
      requiresDeployment: boolean | null
    }
    documentOperations?: CatalogDetail[]
    operations: (Route & {
      operationId: string
      enabled?: boolean
      callerAppIds?: string[]
      granted?: boolean
    })[]
    changes?: Change[]
    request?: AccessRequest
  }
}
export type EntryEvidence = {
  namespaceReserved: boolean | null
  originStatus: 'protected' | 'legacy_unverified' | 'drift' | 'unavailable'
  guardStatus: NonNullable<Diagnosis['guardStatus']> | null
  checkedAt: string
  reasons: (
    | 'namespace_unknown'
    | 'namespace_unreserved'
    | 'origin_unavailable'
    | 'legacy_origin'
    | 'origin_drift'
    | 'public_url'
    | 'extra_trigger'
    | 'domain_alias'
    | 'guard_unverified'
    | 'risk_accepted'
  )[]
}
export type EnvironmentCaller = { callerAppId: string; callerAppEnvironmentId: string }
export type EnvironmentProvider = { targetAppId: string; targetAppEnvironmentId: string }
export type EnvironmentGrant = EnvironmentProvider & EnvironmentCaller & Route & { operationId: string }
export type GrantReceipt = {
  edgeId: string
  status: 'accepted' | 'pending_deployment' | 'publication_confirmed' | 'revoking' | 'denial_verified' | 'revocation_confirmed'
}
export type KeyRotation = { requestId: string; affectedEdges: number; status: 'disabling' | 'pending_deployment' }
export type KeyStatus = { reservationId: string; affectedEdges: number; status: 'available' | KeyRotation['status'] }

export type OriginStatus = {
  status: 'unconfigured' | 'pending_deployment' | 'pending' | 'passed' | 'failed' | 'unknown'
  revision: number | null
  deploymentId: string | null
  checkedAt: string | null
  failure: 'binding' | 'trigger' | 'public' | 'missing' | 'wrong' | 'positive' | 'unavailable' | null
}

export interface InternalApi {
  originStatus(target: EnvironmentProvider): Promise<OriginStatus>
  recheckOrigin(target: EnvironmentProvider): Promise<OriginStatus>
  resetOrigin(target: EnvironmentProvider, expectedRevision: number): Promise<{ revision: number }>
  checkEnvironmentGrant(input: EnvironmentGrant): Promise<{ grant: GrantReceipt | null }>
  grantEnvironment(input: EnvironmentGrant): Promise<GrantReceipt>
  environmentGrant(target: EnvironmentProvider, edgeId: string): Promise<GrantReceipt>
  revokeEnvironment(target: EnvironmentProvider, edgeId: string): Promise<GrantReceipt>
  environmentKeyStatus(caller: EnvironmentCaller): Promise<KeyStatus>
  reauthorizeEnvironment(caller: EnvironmentCaller, reservationId: string): Promise<KeyRotation>
  entryEvidence(appId: string): Promise<EntryEvidence>
  catalog(team: string, q: string, cursor: string, appEnvironmentId?: string): Promise<Page<CatalogItem>>
  detail(team: string, id: string, appEnvironmentId?: string): Promise<CatalogDetail>
  validate(app: string, content: string, appEnvironmentId?: string): Promise<{ version: number }>
  draft(app: string, content: string, expectedVersion: number, appEnvironmentId?: string): Promise<DocumentVersion>
  diff(app: string, id: string, appEnvironmentId?: string): Promise<DocumentDiff>
  publish(app: string, id: string, input: Publication): Promise<DocumentVersion>
  preview(app: string, id: string): Promise<Preview>
  change(app: string, binding: Binding, action: 'bind' | 'retire'): Promise<Preview>
  grant(app: string, binding: Binding, callerAppId: string): Promise<Preview>
  revoke(app: string, binding: Binding, callerAppId: string): Promise<Preview>
  access(app: string, id: string): Promise<OwnAccess>
  withdraw(app: string, binding: Binding): Promise<OwnAccess>
  diagnose(app: string, id: string): Promise<Diagnosis>
  requests(app: string, kind: 'requests' | 'inbox', cursor: string): Promise<Page<AccessRequest>>
  create(app: string, targetAppId: string, operationIds: string[], purpose: string): Promise<AccessRequest>
  decision(app: string, request: AccessRequest, approvedOperationIds: string[]): Promise<AccessRequest>
  cancel(app: string, request: AccessRequest): Promise<AccessRequest>
  confirmations(team: string): Promise<{ items: Confirmation[] }>
  confirmation(team: string, id: string): Promise<Confirmation>
  review(team: string, id: string, action: 'approve' | 'reject', digest: string): Promise<Confirmation>
}
