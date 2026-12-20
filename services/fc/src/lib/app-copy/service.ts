import { ApiError } from "../http-utils.js";
import type { CopyJob, CopyJobView, CopyRequest } from "./contract.js";

export interface CopyAccessStore {
  enqueue(input: CopyRequest): Promise<CopyJob>;
  get(id: string): Promise<CopyJob | null>;
  authorize(userId: string, appId: string, targetTeamId: string): Promise<boolean>;
}

function publicState(job: CopyJob): CopyJobView {
  const view: CopyJobView = { id: job.id, status: job.status, stage: job.stage };
  if (job.status === "succeeded") view.targetAppId = job.targetAppId;
  if (job.errorCode) view.errorCode = job.errorCode;
  return view;
}

export class AppCopyService {
  constructor(private readonly store: CopyAccessStore) {}

  async start(request: CopyRequest): Promise<CopyJobView> {
    if (
      request.sharedContentConfirmed !== true ||
      typeof request.idempotencyKey !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(request.idempotencyKey) ||
      /\s/.test(request.idempotencyKey) ||
      typeof request.name !== "string" ||
      !request.name.trim() ||
      request.name.length > 120
    ) {
      throw new ApiError(400, "invalid_copy_request", "Invalid name, confirmation, or idempotency key.");
    }
    return publicState(await this.store.enqueue({ ...request, name: request.name.trim() }));
  }

  async status(userId: string, sourceAppId: string, id: string): Promise<CopyJobView | null> {
    const job = await this.store.get(id);
    if (!job || job.userId !== userId || job.sourceAppId !== sourceAppId) return null;
    if (!await this.store.authorize(userId, sourceAppId, job.targetTeamId)) return null;
    return publicState(job);
  }
}
