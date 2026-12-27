import { ApiError } from "../http-utils.js";

/** Only literal database-issued codes are provider identities. */
export function environmentCode(value: string): string {
  if (typeof value !== "string" || value.length !== 14 || !/^e-[0-9a-hjkmnp-tv-z]{12}$/.test(value)) {
    throw new ApiError(409, "invalid_app_function_identity", "invalid app function identity");
  }
  return value;
}
