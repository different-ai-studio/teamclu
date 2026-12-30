import { getFreshAccessToken, refreshSession } from "@/lib/auth/session-store";
import type { AuthBackend } from "@/lib/backend/types";

export class CloudApiError extends Error {
  status: number;
  code: string;
  requestId: string | null;
  details: Record<string, unknown> | null;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId: string | null,
    details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = "CloudApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }
}

/**
 * Asks the user to re-verify their mailbox when a session minted by WeCom
 * sign-in attempts a privileged change. Resolves true once verified, false if
 * the user cancels. Registered by the step-up dialog; absent in tests.
 */
let stepUpHandler: (() => Promise<boolean>) | null = null;
export function setStepUpHandler(handler: (() => Promise<boolean>) | null) {
  stepUpHandler = handler;
}

/** 401 / missing session -- not a transient blip the next tick will heal. */
export function isCloudAuthError(error: unknown): boolean {
  return error instanceof CloudApiError && (error.status === 401 || error.code === "missing_auth")
}

export type PostRawOptions = {
  contentType?: string;
  signal?: AbortSignal;
  /** Inactivity/request timeout in milliseconds. */
  timeoutMs?: number;
  onUploadProgress?: (progress: { loaded: number; total: number }) => void;
};

export type CloudApiClient = {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown, options?: { idempotencyKey?: string }): Promise<T>;
  patch<T>(path: string, body: unknown, options?: { idempotencyKey?: string }): Promise<T>;
  put<T>(path: string, body: unknown, options?: { idempotencyKey?: string }): Promise<T>;
  delete<T>(path: string, options?: { idempotencyKey?: string; body?: unknown }): Promise<T>;
  postRaw<T>(path: string, body: BodyInit, options?: PostRawOptions): Promise<T>;
  getRaw(path: string): Promise<Response>;
};

function createUploadAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Upload cancelled", "AbortError");
  }
  const error = new Error("Upload cancelled");
  error.name = "AbortError";
  return error;
}

function createUploadTimeoutError(): CloudApiError {
  return new CloudApiError(408, "upload_timeout", "Upload timed out.", null);
}

function estimateBodyByteLength(body?: BodyInit): number {
  if (!body) return 0;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof body === "string") return body.length;
  return 0;
}

function parseJsonSafe(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createCloudApiClient(args: {
  baseUrl: string;
  auth: Pick<AuthBackend, "getSession">;
  fetchImpl?: typeof fetch;
}): CloudApiClient {
  const baseUrl = args.baseUrl.replace(/\/+$/, "");
  const fetchImpl = args.fetchImpl ?? fetch;
  const hasCustomFetch = Boolean(args.fetchImpl);

  async function resolveAccessToken(): Promise<string> {
    try {
      return await getFreshAccessToken();
    } catch {
      throw new CloudApiError(401, "missing_auth", "Missing auth session access token.", null);
    }
  }

  async function request<T>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    options: { idempotencyKey?: string } = {},
    retried = false,
    steppedUp = false,
  ): Promise<T> {
    const accessToken = await resolveAccessToken();

    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "X-Request-Id": createRequestId(),
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;

    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;

    if (!response.ok) {
      if (response.status === 401 && !retried) {
        try {
          await refreshSession();
          return request(method, path, body, options, true, steppedUp);
        } catch {
          // Fall through — surface the original 401 below.
        }
      }
      const error = data?.error;
      if (response.status === 403 && error?.code === "step_up_required" && !steppedUp && stepUpHandler) {
        if (await stepUpHandler()) return request(method, path, body, options, retried, true);
      }
      throw new CloudApiError(
        response.status,
        typeof error?.code === "string" ? error.code : "internal",
        typeof error?.message === "string" ? error.message : "Cloud API request failed.",
        response.headers.get("X-Request-Id") ?? error?.requestId ?? null,
        error?.details && typeof error.details === "object" ? error.details : null,
      );
    }

    return data as T;
  }

  async function requestRaw(
    method: "GET" | "POST",
    path: string,
    body?: BodyInit,
    options: PostRawOptions = {},
    retried = false,
  ): Promise<Response> {
    if (options.signal?.aborted) {
      throw createUploadAbortError();
    }
    const accessToken = await resolveAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "X-Request-Id": createRequestId(),
    };
    if (options.contentType) headers["Content-Type"] = options.contentType;

    const totalBytes = estimateBodyByteLength(body);
    if (method === "POST" && options.onUploadProgress) {
      options.onUploadProgress({ loaded: 0, total: totalBytes });
    }

    const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 0;
    const controller = options.signal || timeoutMs > 0 ? new AbortController() : null;
    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const onExternalAbort = () => controller?.abort();

    if (controller && options.signal) {
      if (options.signal.aborted) {
        throw createUploadAbortError();
      }
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    if (controller && timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }

    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        body,
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (err) {
      if (timedOut) throw createUploadTimeoutError();
      if (options.signal?.aborted) throw createUploadAbortError();
      throw err;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (controller && options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
    }

    if (response.status === 401 && !retried && !options.signal?.aborted) {
      try {
        await refreshSession();
        return requestRaw(method, path, body, options, true);
      } catch {
        // Return the original 401 response.
      }
    }
    if (method === "POST" && response.ok && options.onUploadProgress && totalBytes > 0) {
      options.onUploadProgress({ loaded: totalBytes, total: totalBytes });
    }
    return response;
  }

  async function postRawWithXhr<T>(
    path: string,
    body: BodyInit,
    options: PostRawOptions = {},
    retried = false,
  ): Promise<T> {
    if (options.signal?.aborted) {
      throw createUploadAbortError();
    }
    const accessToken = await resolveAccessToken();
    const requestId = createRequestId();
    const totalEstimate = estimateBodyByteLength(body);

    const outcome = await new Promise<
      | { kind: "ok"; status: number; responseText: string; responseRequestId: string | null }
      | { kind: "error"; error: Error }
    >((resolve) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      let timedOut = false;
      let lastLoaded = 0;
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      let hardTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (
        result:
          | { kind: "ok"; status: number; responseText: string; responseRequestId: string | null }
          | { kind: "error"; error: Error },
      ) => {
        if (settled) return;
        settled = true;
        if (stallTimer) clearTimeout(stallTimer);
        if (hardTimer) clearTimeout(hardTimer);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
        resolve(result);
      };

      const stallTimeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 0;
      const resetStallTimer = () => {
        if (stallTimeoutMs <= 0) return;
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          timedOut = true;
          xhr.abort();
        }, stallTimeoutMs);
      };

      const onAbort = () => {
        xhr.abort();
      };

      if (options.signal) {
        if (options.signal.aborted) {
          finish({ kind: "error", error: createUploadAbortError() });
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      xhr.open("POST", `${baseUrl}${path}`, true);
      xhr.setRequestHeader("Authorization", `Bearer ${accessToken}`);
      xhr.setRequestHeader("X-Request-Id", requestId);
      if (options.contentType) {
        xhr.setRequestHeader("Content-Type", options.contentType);
      }

      if (options.onUploadProgress) {
        options.onUploadProgress({ loaded: 0, total: totalEstimate });
        xhr.upload.onprogress = (event) => {
          const total = event.lengthComputable && event.total > 0 ? event.total : totalEstimate;
          if (event.loaded > lastLoaded) {
            lastLoaded = event.loaded;
            resetStallTimer();
          }
          options.onUploadProgress?.({ loaded: event.loaded, total });
        };
        xhr.upload.onload = () => {
          resetStallTimer();
          if (totalEstimate > 0) {
            options.onUploadProgress?.({ loaded: totalEstimate, total: totalEstimate });
          }
        };
      }

      xhr.onload = () => {
        finish({
          kind: "ok",
          status: xhr.status,
          responseText: xhr.responseText ?? "",
          responseRequestId: xhr.getResponseHeader("X-Request-Id"),
        });
      };
      xhr.onerror = () => {
        finish({
          kind: "error",
          error: new Error("Network error while uploading attachment."),
        });
      };
      xhr.onabort = () => {
        finish({
          kind: "error",
          error: timedOut ? createUploadTimeoutError() : createUploadAbortError(),
        });
      };

      if (stallTimeoutMs > 0) {
        resetStallTimer();
        const hardCapMs = Math.max(stallTimeoutMs * 6, 300_000);
        hardTimer = setTimeout(() => {
          timedOut = true;
          xhr.abort();
        }, hardCapMs);
      }

      xhr.send(body as XMLHttpRequestBodyInit);
    });

    if (outcome.kind === "error") {
      throw outcome.error;
    }

    if (outcome.status === 401 && !retried && !options.signal?.aborted) {
      try {
        await refreshSession();
        return postRawWithXhr(path, body, options, true);
      } catch {
        // Fall through to surface the 401 below.
      }
    }

    const data = parseJsonSafe(outcome.responseText) as {
      error?: { code?: unknown; message?: unknown; requestId?: unknown; details?: unknown };
    } | null;

    if (outcome.status < 200 || outcome.status >= 300) {
      const error = data?.error;
      throw new CloudApiError(
        outcome.status,
        typeof error?.code === "string" ? error.code : "internal",
        typeof error?.message === "string" ? error.message : "Cloud API request failed.",
        outcome.responseRequestId ?? (typeof error?.requestId === "string" ? error.requestId : null),
        error?.details && typeof error.details === "object"
          ? (error.details as Record<string, unknown>)
          : null,
      );
    }

    return data as T;
  }

  return {
    get: (path) => request("GET", path),
    post: (path, body, options) => request("POST", path, body, options),
    patch: (path, body, options) => request("PATCH", path, body, options),
    put: (path, body, options) => request("PUT", path, body, options),
    delete: (path, options) => request("DELETE", path, options?.body, options),
    postRaw: <T>(path: string, body: BodyInit, options?: PostRawOptions) => {
      if (
        options?.onUploadProgress &&
        !hasCustomFetch &&
        typeof XMLHttpRequest !== "undefined"
      ) {
        return postRawWithXhr<T>(path, body, options);
      }
      return requestRaw("POST", path, body as BodyInit, options).then(async (res) => {
        const text = await res.text();
        const data = parseJsonSafe(text) as {
          error?: { code?: unknown; message?: unknown; requestId?: unknown; details?: unknown };
        } | null;
        if (!res.ok) {
          const error = data?.error;
          throw new CloudApiError(
            res.status,
            typeof error?.code === "string" ? error.code : "internal",
            typeof error?.message === "string" ? error.message : "Cloud API request failed.",
            res.headers.get("X-Request-Id") ??
              (typeof error?.requestId === "string" ? error.requestId : null),
            error?.details && typeof error.details === "object"
              ? (error.details as Record<string, unknown>)
              : null,
          );
        }
        return data as T;
      });
    },
    getRaw: (path) => requestRaw("GET", path),
  };
}

function createRequestId(): string {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject?.randomUUID) return cryptoObject.randomUUID().replace(/-/g, "").slice(0, 32);
  return Math.random().toString(36).slice(2).padEnd(12, "0").slice(0, 12);
}
