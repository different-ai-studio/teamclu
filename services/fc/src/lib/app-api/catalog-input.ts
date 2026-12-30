import { ApiError } from '../http-utils.js';
import { isApigOperation } from './internal-path.js';
import { isInternalApiRoute, stageOneUuid } from './stage-one.js';

export function invalid(): never {
  throw new ApiError(422, 'validation_failed', 'Invalid API catalog request');
}

export function body(ctx, allowed: string[]) {
  if (ctx.event.rawQueryString) invalid();
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(ctx.rawBody));
  } catch { invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) invalid();
  return value;
}

export function text(value: unknown, length: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > length || value.includes('\0')) invalid();
  return value;
}

export function version(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 2147483647) invalid();
  return value;
}

export function previewToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) invalid();
  return value;
}

export function retirementPreviews(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 200) invalid();
  return Object.fromEntries(Object.entries(value).map(([id, token]) => [stageOneUuid(id), previewToken(token)]));
}

// Only the trusted environment-specific adapter selects the wider grammar.
export function operationValidator(mode: 'kong' | 'apig') {
  return mode === 'apig' ? isApigOperation : isInternalApiRoute;
}
