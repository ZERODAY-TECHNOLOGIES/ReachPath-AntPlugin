// HTTP requests to ReachPath: headers, retries, Idempotency-Key and errors.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import { API_PREFIX, ErrorBody, type ErrorCode, errorMessages, HEADERS, RETRY_DELAYS_SECONDS, RETRY_JITTER } from "./contract.ts";
import type { Log } from "./log.ts";
import { redact } from "./redact.ts";

/** The codes of the contract, plus the ones that never come from the server. */
export type ApiErrorCode = ErrorCode | "unavailable" | "bad_response" | "cancelled";

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly retryAfterMs: number | null;
  constructor(code: ApiErrorCode, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 180_000;
const MAX_RETRY_AFTER_MS = 60_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** The wait before retry number `attempt`, counted from 0. The last step repeats. */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const seconds = RETRY_DELAYS_SECONDS[Math.min(attempt, RETRY_DELAYS_SECONDS.length - 1)] as number;
  return Math.round(seconds * 1000 * (1 + (random() * 2 - 1) * RETRY_JITTER));
}

export type ApiOptions = {
  baseUrl: string;
  key: string;
  pluginVersion: string;
  instanceId: string;
  timeScale: number;
  log: Log;
  fetch?: typeof fetch;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export type CallOptions = {
  signal?: AbortSignal | undefined;
  /** How many times to try again. Background work that repeats anyway uses 0. */
  retries?: number;
};
export type Api = ReturnType<typeof createApi>;

export function createApi(options: ApiOptions) {
  const { baseUrl, key, pluginVersion, instanceId, timeScale, log } = options;
  const send = options.fetch ?? fetch;
  const random = options.random ?? Math.random;
  const sleep =
    options.sleep ??
    (async (ms: number, signal?: AbortSignal) => {
      await delay(ms * timeScale, undefined, signal ? { signal } : {});
    });
  const listeners = new Set<(error: ApiError) => void>();
  // After these two answers nothing works until the user acts, so no more requests are made.
  let stopped: ApiError | null = null;

  const headers = {
    [HEADERS.authorization]: `Bearer ${key}`,
    [HEADERS.pluginVersion]: pluginVersion,
    [HEADERS.instance]: instanceId,
  };

  /** Text from the server becomes one short line without keys. */
  const tidy = (text: string) =>
    redact(text, [key])
      .replace(/[\p{C}\s]+/gu, " ")
      .trim()
      .slice(0, 300);

  async function toError(response: Response): Promise<ApiError> {
    const parsed = ErrorBody.safeParse(await readJson(response).catch(() => null));
    const code: ApiErrorCode = parsed.success
      ? parsed.data.error.code
      : response.status === 401
        ? "key_invalid"
        : response.status === 429
          ? "slow_down"
          : "bad_response";
    if (code === "bad_response") return new ApiError(code, "ReachPath sent an answer this plugin does not understand.");
    const own = code === "key_invalid" || code === "client_too_old";
    const message = (!own && parsed.success && tidy(parsed.data.error.message)) || errorMessages[code];
    if (code !== "slow_down") return new ApiError(code, message);
    const wait = retryAfterMs(response.headers.get(HEADERS.retryAfter));
    return new ApiError(code, `ReachPath asked to slow down. Try again in ${Math.ceil(wait / 1000)} seconds.`, wait);
  }

  function fail(error: ApiError): never {
    if (error.code === "key_invalid" || error.code === "client_too_old") stopped = error;
    for (const listener of listeners) listener(error);
    throw error;
  }

  async function request<T>(
    method: string,
    path: string,
    init: { body?: string | FormData; extra?: Record<string, string>; timeoutMs?: number },
    schema: z.ZodType<T> | null,
    call: CallOptions,
  ): Promise<T> {
    const { signal, retries = RETRY_DELAYS_SECONDS.length } = call;
    const requestHeaders: Record<string, string> = { ...headers, Accept: "application/json", ...init.extra };
    if (typeof init.body === "string") requestHeaders["Content-Type"] = "application/json";

    for (let attempt = 0; ; attempt++) {
      if (stopped) throw stopped;
      if (signal?.aborted) throw cancelled();
      const started = Date.now();
      let waitMs: number;
      let error: ApiError;
      try {
        const timeout = AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS);
        const response = await send(baseUrl + API_PREFIX + path, {
          method,
          headers: requestHeaders,
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          ...(init.body === undefined ? {} : { body: init.body }),
        });
        log("request", { status: response.status, attempt, ms: Date.now() - started });
        if (response.ok) {
          if (!schema) {
            await response.body?.cancel();
            return undefined as T;
          }
          const parsed = schema.safeParse(await readJson(response));
          if (parsed.success) return parsed.data;
          return fail(new ApiError("bad_response", "ReachPath sent an answer this plugin does not understand."));
        }
        if (response.status >= 500) {
          await response.body?.cancel();
          error = unavailable();
          waitMs = retryDelayMs(attempt, random);
        } else {
          error = await toError(response);
          if (error.retryAfterMs === null || error.retryAfterMs > MAX_RETRY_AFTER_MS) return fail(error);
          waitMs = error.retryAfterMs;
        }
      } catch (cause) {
        if (cause instanceof ApiError) throw cause;
        if (signal?.aborted) throw cancelled();
        log("request_failed", { code: "network", attempt, ms: Date.now() - started });
        error = unavailable();
        waitMs = retryDelayMs(attempt, random);
      }
      if (attempt >= retries) return fail(error);
      await sleep(waitMs, signal).catch(() => {
        throw cancelled();
      });
    }
  }

  const write = () => ({ [HEADERS.idempotencyKey]: randomUUID() });

  return {
    get: <T>(path: string, schema: z.ZodType<T>, call: CallOptions = {}) => request("GET", path, {}, schema, call),
    post: <T>(path: string, body: unknown, schema: z.ZodType<T> | null, call: CallOptions = {}) =>
      request("POST", path, { body: JSON.stringify(body), extra: write() }, schema, call),
    upload: <T>(path: string, form: FormData, schema: z.ZodType<T>, call: CallOptions = {}) =>
      request("POST", path, { body: form, extra: write(), timeoutMs: UPLOAD_TIMEOUT_MS }, schema, call),

    /** One attempt, for closing: there is no time to retry. */
    async remove(path: string, signal: AbortSignal): Promise<void> {
      if (stopped) return;
      const response = await send(baseUrl + API_PREFIX + path, {
        method: "DELETE",
        headers: { ...headers, ...write() },
        redirect: "error",
        signal,
      });
      await response.body?.cancel();
    },

    /** Opens the event stream. One attempt: the caller decides when to try again. */
    async stream(path: string, lastEventId: string | null, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
      if (stopped) throw stopped;
      const response = await send(baseUrl + API_PREFIX + path, {
        headers: { ...headers, Accept: "text/event-stream", ...(lastEventId ? { [HEADERS.lastEventId]: lastEventId } : {}) },
        redirect: "error",
        signal,
      });
      log("stream", { status: response.status });
      if (response.status >= 500) throw unavailable();
      if (!response.ok) return fail(await toError(response));
      if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
        await response.body?.cancel();
        throw new ApiError("bad_response", "ReachPath sent an answer this plugin does not understand.");
      }
      return response.body;
    },

    onError(listener: (error: ApiError) => void) {
      listeners.add(listener);
    },
  };
}

const cancelled = () => new ApiError("cancelled", "The request was cancelled.");
const unavailable = () => new ApiError("unavailable", "ReachPath cannot be reached right now. Try again later.");

function retryAfterMs(value: string | null): number {
  if (value && /^\d+$/.test(value.trim())) return Number(value) * 1000;
  const date = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(date) ? 1000 : Math.max(0, date - Date.now());
}

async function readJson(response: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new ApiError("bad_response", "ReachPath sent an answer that is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}
