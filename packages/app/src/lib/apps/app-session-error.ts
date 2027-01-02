/** Why a new app session could not be created. */
export type AppSessionFailure =
  | 'branchUnbound'
  | 'branchMissing'
  | 'noEnvironment'
  | 'environmentChanged'
  | 'environmentUnavailable'
  | 'forbidden'
  | 'upgradeRequired'
  | 'teamChanged'
  | 'noActor'
  | 'unknown'

export class AppSessionError extends Error {
  readonly reason: AppSessionFailure

  constructor(reason: AppSessionFailure, message: string) {
    super(message)
    this.name = 'AppSessionError'
    this.reason = reason
  }
}

const BY_CODE = new Map<string, AppSessionFailure>([
  ['branch_missing', 'branchMissing'],
  ['app_work_binding_conflict', 'environmentChanged'],
  ['app_environment_conflict', 'environmentChanged'],
  ['app_environment_required', 'noEnvironment'],
  ['app_environment_unavailable', 'environmentUnavailable'],
  ['app_environment_upgrade_required', 'upgradeRequired'],
])

export function appSessionFailure(error: unknown): AppSessionFailure {
  if (error instanceof AppSessionError) return error.reason
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown }
  const known = typeof code === 'string' ? BY_CODE.get(code) : undefined
  return known ?? (status === 403 ? 'forbidden' : 'unknown')
}
