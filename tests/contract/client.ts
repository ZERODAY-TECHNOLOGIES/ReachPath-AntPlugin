import { randomBytes } from "node:crypto";
import { expect } from "vitest";
import {
  API_PREFIX,
  ErrorBody,
  type ErrorCode,
  type EventData,
  type EventName,
  HEADERS,
  PluginEvent,
  errorStatus,
  paths,
} from "../../src/contract.ts";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(): string {
  let time = Date.now();
  let head = "";
  for (let i = 0; i < 10; i += 1) {
    head = ALPHABET.charAt(time % 32) + head;
    time = Math.floor(time / 32);
  }
  return head + [...randomBytes(16)].map((byte) => ALPHABET.charAt(byte % 32)).join("");
}

export interface CallOptions {
  body?: unknown;
  form?: FormData;
  idempotencyKey?: string | null;
  /** `null` leaves the header out. */
  headers?: Record<string, string | null>;
}

export interface Reply {
  status: number;
  headers: Headers;
  body: unknown;
}

export interface StreamedEvent {
  id: string | undefined;
  event: PluginEvent;
}

/** A plain HTTP client: it sends what it is told, also when that is wrong. */
export class Client {
  readonly baseUrl: string;
  readonly key: string;
  readonly instanceId: string | undefined;

  constructor(baseUrl: string, key: string, instanceId?: string) {
    this.baseUrl = baseUrl;
    this.key = key;
    this.instanceId = instanceId;
  }

  private headers(extra: Record<string, string | null> = {}): Headers {
    const headers = new Headers({
      [HEADERS.authorization]: `Bearer ${this.key}`,
      [HEADERS.pluginVersion]: "0.1.0",
    });
    if (this.instanceId !== undefined) headers.set(HEADERS.instance, this.instanceId);
    for (const [name, value] of Object.entries(extra)) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
    return headers;
  }

  async call(method: string, path: string, options: CallOptions = {}): Promise<Reply> {
    const headers = this.headers(options.headers);
    if (method !== "GET" && options.idempotencyKey !== null) {
      headers.set(HEADERS.idempotencyKey, options.idempotencyKey ?? ulid());
    }
    const init: RequestInit = { method, headers };
    if (options.form) init.body = options.form;
    else if (options.body !== undefined) {
      headers.set("Content-Type", "application/json");
      init.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    }
    const response = await fetch(`${this.baseUrl}${API_PREFIX}${path}`, init);
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text === "" ? undefined : JSON.parse(text) };
  }

  accept(taskId: string, permissionMode = "default", options: CallOptions = {}): Promise<Reply> {
    const body = { instance_id: this.instanceId, permission_mode: permissionMode };
    return this.call("POST", paths.accept(taskId), { body, ...options });
  }

  finish(taskId: string, extra: Record<string, unknown> = {}, options: CallOptions = {}): Promise<Reply> {
    const body = { instance_id: this.instanceId, outcome: "done", answer: "Done.", file_ids: [], ...extra };
    return this.call("POST", paths.finish(taskId), { body, ...options });
  }

  heartbeat(activeTaskId: string | null = null, waiting = false, permissionMode = "default", options: CallOptions = {}): Promise<Reply> {
    const body = { active_task_id: activeTaskId, waiting_in_window: waiting, permission_mode: permissionMode };
    return this.call("POST", paths.heartbeat(this.instanceId ?? ""), { body, ...options });
  }

  upload(taskId: string, name: string, content: Uint8Array<ArrayBuffer>, sha256: string, options: CallOptions = {}): Promise<Reply> {
    const form = new FormData();
    form.set("name", name);
    form.set("sha256", sha256);
    form.set("file", new Blob([content]), name);
    return this.call("POST", paths.files(taskId), { form, ...options });
  }

  async events(options: { lastEventId?: string; instanceId?: string } = {}): Promise<EventStream | Reply> {
    const abort = new AbortController();
    const headers = this.headers({ Accept: "text/event-stream" });
    if (options.lastEventId !== undefined) headers.set(HEADERS.lastEventId, options.lastEventId);
    const response = await fetch(`${this.baseUrl}${API_PREFIX}${paths.events(options.instanceId ?? this.instanceId ?? "")}`, {
      headers,
      signal: abort.signal,
    });
    if (response.status !== 200 || !response.body) {
      return { status: response.status, headers: response.headers, body: JSON.parse(await response.text()) };
    }
    return new EventStream(response, abort);
  }

  async openEvents(lastEventId?: string): Promise<EventStream> {
    const stream = await this.events(lastEventId === undefined ? {} : { lastEventId });
    if (!(stream instanceof EventStream)) throw new Error(`no event stream: ${stream.status}`);
    return stream;
  }
}

export class EventStream {
  readonly response: Response;
  private readonly abort: AbortController;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";

  constructor(response: Response, abort: AbortController) {
    this.response = response;
    this.abort = abort;
    if (!response.body) throw new Error("no body");
    this.reader = response.body.getReader();
  }

  /** The next event, or `undefined` when the server ends the stream. */
  async next(timeoutMs = 3_000): Promise<StreamedEvent | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const end = this.buffer.indexOf("\n\n");
      if (end >= 0) {
        const block = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 2);
        const parsed = parseBlock(block);
        if (parsed) return parsed;
        continue;
      }
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no event arrived in time")), Math.max(0, deadline - Date.now()));
      });
      try {
        const chunk = await Promise.race([this.reader.read().catch(() => ({ done: true, value: undefined })), timeout]);
        if (chunk.done || !chunk.value) return undefined;
        this.buffer += this.decoder.decode(chunk.value, { stream: true }).replaceAll("\r\n", "\n");
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /** The next event with this name; others are skipped. */
  async until<Name extends EventName>(name: Name): Promise<{ id: string | undefined; data: EventData<Name> }> {
    for (;;) {
      const next = await this.next();
      if (!next) throw new Error(`the stream ended before ${name}`);
      if (next.event.event === name) {
        return { id: next.id, data: next.event.data as EventData<Name> };
      }
    }
  }

  close(): void {
    this.abort.abort();
  }
}

function parseBlock(block: string): StreamedEvent | undefined {
  let id: string | undefined;
  let event = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  if (data.length === 0) return undefined;
  return { id, event: PluginEvent.parse({ event, data: JSON.parse(data.join("\n")) }) };
}

export function expectError(reply: Reply | EventStream, code: ErrorCode): void {
  if (reply instanceof EventStream) {
    reply.close();
    throw new Error(`expected ${code}, got an event stream`);
  }
  expect(reply.body).toMatchObject({ error: { code } });
  expect(reply.status).toBe(errorStatus[code]);
  ErrorBody.parse(reply.body);
}
