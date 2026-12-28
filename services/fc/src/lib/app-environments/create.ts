import { ApiError } from "../http-utils.js";

/** Only literal database-issued codes are provider identities. */
export function environmentCode(value: string): string {
  if (typeof value !== "string" || value.length !== 14 || !/^e-[0-9a-hjkmnp-tv-z]{12}$/.test(value)) {
    throw new ApiError(409, "invalid_app_function_identity", "invalid app function identity");
  }
  return value;
}

/** One Git branch, never a ref expression or a second API path. */
export function validEnvironmentBranch(branch: string): boolean {
  return !!branch && !branch.startsWith("-") && branch !== "@" && !branch.includes("..")
    && !branch.includes("@{") && !branch.endsWith(".") && !/[\x00-\x20\x7f~^:?*\[\\]/.test(branch)
    && branch.split("/").every(part => !!part && !part.startsWith(".") && !part.endsWith(".lock"));
}
