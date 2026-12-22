// The event stream (SSE), with periodic checks while it is down.
import { setTimeout as delay } from "node:timers/promises";
import { ApiError, retryDelayMs } from "./api.ts";
import { PluginEvent, TIMING } from "./contract.ts";
import { isFinal } from "./instance.ts";
import type { Log } from "./log.ts";

export type SseMessage = { id: string | null; event: string; data: string };

const MAX_EVENT_CHARS = 1024 * 1024;
/** Three missed pings: the connection is dead even if nobody closed it. */
const SILENCE_MS = TIMING.pingSeconds * 3 * 1000;
/** A connection that lived this long was a good one, so the next wait starts from the beginning. */
const STABLE_MS = 30_000;

export function createSseParser(onMessage: (message: SseMessage) => void): (chunk: Uint8Array) => void {
  const decoder = new TextDecoder();
  let buffer = "";
  let id: string | null = null;
  let event = "";
  let data: string[] = [];

  function line(text: string) {
    if (text === "") {
      if (data.length) onMessage({ id, event: event || "message", data: data.join("\n") });
      event = "";
      data = [];
      return;
    }
    const colon = text.indexOf(":");
    if (colon === 0) return;
    const field = colon < 0 ? text : text.slice(0, colon);
    const value = colon < 0 ? "" : text.slice(colon + 1).replace(/^ /, "");
    if (field === "id" && !value.includes("\0")) id = value;
    else if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }

  return (chunk) => {
    buffer += decoder.decode(chunk, { stream: true });
    for (;;) {
      const end = buffer.search(/[\r\n]/);
      // A carriage return at the very end may be half of a CRLF.
      if (end < 0 || (buffer[end] === "\r" && end === buffer.length - 1)) break;
      line(buffer.slice(0, end));
      buffer = buffer.slice(end + (buffer[end] === "\r" && buffer[end + 1] === "\n" ? 2 : 1));
    }
    if (buffer.length + data.reduce((sum, part) => sum + part.length, 0) > MAX_EVENT_CHARS) throw new Error("event too large");
  };
}

export type FollowOptions = {
  open: (lastEventId: string | null, signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
  onEvent: (event: Exclude<PluginEvent, { event: "ping" }>) => void;
  /** Reads the list of tasks: after each opening, and periodically while the stream is down. */
  sync: () => Promise<void>;
  /** The server refused the stream for a reason that repeating does not solve. */
  onRefused: (error: ApiError) => Promise<void>;
  timeScale: number;
  signal: AbortSignal;
  log: Log;
};

export async function followEvents(options: FollowOptions): Promise<void> {
  const { open, onEvent, sync, onRefused, timeScale, signal, log } = options;
  let lastEventId: string | null = null;
  let failures = 0;
  let polling: AbortController | null = null;

  const safeSync = () => sync().catch(() => {});

  async function poll(stop: AbortSignal) {
    while (!stop.aborted) {
      await delay(TIMING.pollSeconds * 1000 * timeScale, undefined, { signal: stop }).catch(() => {});
      if (!stop.aborted) await safeSync();
    }
  }

  while (!signal.aborted) {
    const started = Date.now();
    const connection = new AbortController();
    let silence: NodeJS.Timeout | undefined;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => connection.abort(), SILENCE_MS * timeScale);
    };
    try {
      heard();
      const both = AbortSignal.any([signal, connection.signal]);
      const stream = await open(lastEventId, both);
      polling?.abort();
      polling = null;
      log("stream_open");
      void safeSync();

      const parse = createSseParser((message) => {
        if (message.id !== null) lastEventId = message.id;
        const event = readEvent(message);
        if (event && event.event !== "ping") onEvent(event);
      });
      const reader = stream.getReader();
      const cancel = () => void reader.cancel().catch(() => {});
      both.addEventListener("abort", cancel, { once: true });
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          heard();
          parse(value);
        }
      } finally {
        both.removeEventListener("abort", cancel);
        cancel();
      }
    } catch (error) {
      if (error instanceof ApiError && !signal.aborted) {
        if (isFinal(error)) break;
        if (error.code !== "unavailable") await onRefused(error).catch(() => {});
      }
    } finally {
      clearTimeout(silence);
    }
    if (signal.aborted) break;
    log("stream_lost");
    if (!polling) {
      polling = new AbortController();
      void poll(AbortSignal.any([signal, polling.signal]));
    }
    if (Date.now() - started > STABLE_MS * timeScale) failures = 0;
    await delay(retryDelayMs(failures++) * timeScale, undefined, { signal }).catch(() => {});
  }
  polling?.abort();
}

function readEvent(message: SseMessage): PluginEvent | null {
  let data: unknown;
  try {
    data = JSON.parse(message.data);
  } catch {
    return null;
  }
  const parsed = PluginEvent.safeParse({ event: message.event, data });
  return parsed.success ? parsed.data : null;
}
