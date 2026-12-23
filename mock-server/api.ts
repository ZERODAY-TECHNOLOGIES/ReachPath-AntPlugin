import type { IncomingMessage, ServerResponse } from "node:http";
import type { z } from "zod";
import {
  API_PREFIX,
  AcceptRequest,
  CrmSearchQuery,
  type ErrorBody,
  type ErrorCode,
  FinishRequest,
  HEADERS,
  HeartbeatRequest,
  IdempotencyKey,
  LIMITS,
  PluginVersion,
  ProgressRequest,
  ProjectTasksQuery,
  QuestionRequest,
  RegisterRequest,
  ReleaseRequest,
  Ulid,
  UploadFields,
  errorMessages,
  errorStatus,
} from "../src/contract.ts";
import { ApiError } from "./errors.ts";
import { type Computer, type Instance, type Listener, type ReachPath, type Reply, sha256 } from "./reachpath.ts";

/** The boundary lines and field names around an uploaded file. */
const MULTIPART_OVERHEAD = 64 * 1024;
/** After this much of a refused body, the connection is cut instead of drained. */
const MAX_DRAINED_BYTES = 64 * 1024 * 1024;

/** A failure asked for by a test. */
export interface Fault {
  /** Defaults to any method. */
  method?: string;
  /** The end of the path, for example `/finish`. Defaults to any path. */
  path?: string;
  /** How many requests it affects. Defaults to one. */
  times?: number;
  /** Answer with this status. With a `code`, in the shape of the contract. */
  status?: number;
  code?: ErrorCode;
  retryAfterSeconds?: number;
  /** Cut the connection: before the work is done, or after it, so only the answer is lost. */
  drop?: "before" | "after";
}

/** What the server saw, without the key and without bodies. */
export interface SeenRequest {
  method: string;
  path: string;
  status: number | "dropped";
  idempotencyKey: string | undefined;
}

interface Context {
  method: string;
  computer: Computer;
  request: IncomingMessage;
  body: Body;
  query: URLSearchParams;
}

type Body = { tooLarge: true } | { tooLarge: false; data: Buffer };

type Handler = (context: Context, params: string[]) => Reply | Promise<Reply> | StreamReply;
interface StreamReply {
  stream: (response: ServerResponse) => void;
}

export class Api {
  readonly faults: Fault[] = [];
  readonly seen: SeenRequest[] = [];
  private readonly reachpath: ReachPath;
  private readonly routes: Array<{ method: string; pattern: RegExp; handler: Handler; maxBody: number }> = [];

  constructor(reachpath: ReachPath) {
    this.reachpath = reachpath;
    this.route("POST", "/instances", (context) => this.register(context));
    this.route("DELETE", "/instances/:id", (context, [id]) => this.closeInstance(context, id));
    this.route("POST", "/instances/:id/heartbeat", (context, [id]) => this.heartbeat(context, id));
    this.route("GET", "/instances/:id/events", (context, [id]) => this.events(context, id));
    this.route("GET", "/tasks", (context) => {
      return { status: 200, body: { tasks: reachpath.listTasks(this.connected(context)) } };
    });
    this.route("POST", "/tasks/:id/accept", (context, [id]) => this.accept(context, id));
    this.route("POST", "/tasks/:id/progress", (context, [id]) =>
      this.report(context, id, ProgressRequest, (task, body) => {
        reachpath.progress(task, body.note);
        return { status: 204 };
      }),
    );
    this.route("POST", "/tasks/:id/questions", (context, [id]) =>
      this.report(context, id, QuestionRequest, (task, body) => {
        return { status: 201, body: { question_id: reachpath.ask(task, body.question) } };
      }),
    );
    this.route("GET", "/tasks/:id/answers", (context, [id]) => {
      const { instance, task } = this.target(context, id);
      reachpath.requireAccess(task);
      reachpath.requireHeld(instance, task);
      return { status: 200, body: { answers: reachpath.answers(task) } };
    });
    this.route("POST", "/tasks/:id/files", (context, [id]) => this.upload(context, id), LIMITS.fileBytes + MULTIPART_OVERHEAD);
    this.route("POST", "/tasks/:id/finish", (context, [id]) =>
      this.report(context, id, FinishRequest, (task, body, instance) => {
        sameInstance(instance, body.instance_id);
        return { status: 200, body: { state: reachpath.finish(task, body) } };
      }),
    );
    this.route("POST", "/tasks/:id/release", (context, [id]) => {
      // Open also after access was revoked: it tells the requester nothing and frees the window.
      return this.report(context, id, ReleaseRequest, (task) => ({ status: 200, body: { state: reachpath.release(task) } }), false);
    });
    this.route("GET", "/crm/search", (context) => {
      const instance = this.connected(context);
      const query = parse(CrmSearchQuery, Object.fromEntries(context.query));
      return { status: 200, body: { companies: reachpath.searchCompanies(instance, query) } };
    });
    this.route("GET", "/crm/companies/:id", (context, [id]) => {
      return { status: 200, body: reachpath.company(this.connected(context), knownId(id)) };
    });
    this.route("GET", "/projects/tasks", (context) => {
      this.requireProjects();
      const instance = this.connected(context);
      return { status: 200, body: reachpath.listProjectTasks(instance, parse(ProjectTasksQuery, Object.fromEntries(context.query))) };
    });
    this.route("GET", "/projects/tasks/:id", (context, [id]) => {
      this.requireProjects();
      return { status: 200, body: reachpath.projectTask(this.connected(context), knownId(id)) };
    });
  }

  /** An older ReachPath does not know these addresses. */
  private requireProjects(): void {
    if (!this.reachpath.hasProjects) throw new ApiError("not_found");
  }

  private route(method: string, path: string, handler: Handler, maxBody: number = LIMITS.jsonBodyBytes): void {
    const pattern = new RegExp(`^${API_PREFIX}${path.replaceAll(":id", "([^/]+)")}$`);
    this.routes.push({ method, pattern, handler, maxBody });
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const route = this.routes.find((candidate) => candidate.method === method && candidate.pattern.test(path));
    const body = await readBody(request, route?.maxBody ?? LIMITS.jsonBodyBytes);
    const fault = this.takeFault(method, path);
    const seen: SeenRequest = { method, path, status: "dropped", idempotencyKey: header(request, HEADERS.idempotencyKey) };
    this.seen.push(seen);
    if (fault?.drop === "before") {
      request.socket.destroy();
      return;
    }
    if (fault && fault.drop === undefined) {
      seen.status = fault.status ?? (fault.code ? errorStatus[fault.code] : 500);
      sendFault(response, fault, seen.status);
      return;
    }

    let reply: Reply | StreamReply;
    let retryAfter: number | undefined;
    try {
      this.reachpath.tick();
      const computer = this.reachpath.authenticate(bearer(request));
      this.reachpath.countRequest(computer);
      this.requireVersion(request);
      if (!route) throw new ApiError("not_found");
      if (method !== "GET") parseHeader(IdempotencyKey, request, HEADERS.idempotencyKey);
      const params = route.pattern.exec(path)?.slice(1) ?? [];
      reply = await route.handler({ method, computer, request, body, query: url.searchParams }, params);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      retryAfter = error.retryAfterSeconds;
      reply = { status: error.status, body: { error: { code: error.code, message: error.message } } satisfies ErrorBody };
    }

    if (fault?.drop === "after") {
      request.socket.destroy();
      return;
    }
    if ("stream" in reply) {
      seen.status = 200;
      reply.stream(response);
      return;
    }
    seen.status = reply.status;
    if (retryAfter !== undefined) response.setHeader(HEADERS.retryAfter, String(retryAfter));
    send(response, reply);
  }

  private takeFault(method: string, path: string): Fault | undefined {
    const index = this.faults.findIndex(
      (fault) => (fault.method ?? method) === method && path.endsWith(fault.path ?? ""),
    );
    const fault = this.faults[index];
    if (!fault) return undefined;
    fault.times = (fault.times ?? 1) - 1;
    if (fault.times <= 0) this.faults.splice(index, 1);
    return fault;
  }

  private requireVersion(request: IncomingMessage): void {
    const version = parseHeader(PluginVersion, request, HEADERS.pluginVersion);
    if (isOlder(version, this.reachpath.minPlugin)) throw new ApiError("client_too_old");
  }

  private instance(context: Context): Instance {
    const id = parseHeader(Ulid, context.request, HEADERS.instance);
    return this.reachpath.instanceOf(context.computer, id);
  }

  private connected(context: Context): Instance {
    const instance = this.instance(context);
    this.reachpath.requireConnected(instance);
    return instance;
  }

  private target(context: Context, taskId: string | undefined) {
    const instance = this.connected(context);
    return { instance, task: this.reachpath.taskIn(instance.session, knownId(taskId)) };
  }

  /** The reply already given for this key, if any. The same key for another request is refused. */
  private replay(context: Context, content: string): Reply | undefined {
    const known = context.computer.replies.get(header(context.request, HEADERS.idempotencyKey) ?? "");
    if (known && known.fingerprint !== fingerprint(context, content)) {
      throw new ApiError("invalid", "This idempotency key was used for another request.");
    }
    return known?.reply;
  }

  /** Only replies that did something are kept, so an attempt that failed can be repeated. */
  private remember(context: Context, content: string, reply: Reply): Reply {
    const key = header(context.request, HEADERS.idempotencyKey) ?? "";
    context.computer.replies.set(key, { fingerprint: fingerprint(context, content), reply });
    return reply;
  }

  private register(context: Context): Reply {
    const request = parseJson(RegisterRequest, context.body);
    const claimed = header(context.request, HEADERS.instance);
    if (claimed !== undefined && claimed !== request.instance_id) throw instanceMismatch();
    // Repeating it gives the current state, not the one from the first time.
    this.replay(context, JSON.stringify(request));
    return this.remember(context, JSON.stringify(request), {
      status: 200,
      body: this.reachpath.register(context.computer, request),
    });
  }

  private closeInstance(context: Context, id: string | undefined): Reply {
    this.reachpath.closeInstance(context.computer, knownId(id));
    if (parseHeader(Ulid, context.request, HEADERS.instance) !== id) throw instanceMismatch();
    return { status: 204 };
  }

  private heartbeat(context: Context, id: string | undefined): Reply {
    const instance = this.reachpath.instanceOf(context.computer, knownId(id));
    sameInstance(this.instance(context), instance.id);
    const request = parseJson(HeartbeatRequest, context.body);
    const content = JSON.stringify(request);
    const known = this.replay(context, content);
    if (known) return known;
    this.reachpath.heartbeat(instance, request);
    return this.remember(context, content, { status: 204 });
  }

  private accept(context: Context, id: string | undefined): Reply {
    const { instance, task } = this.target(context, id);
    const request = parseJson(AcceptRequest, context.body);
    sameInstance(instance, request.instance_id);
    this.reachpath.requireAccess(task);
    const content = JSON.stringify(request);
    return (
      this.replay(context, content) ??
      this.remember(context, content, { status: 200, body: this.reachpath.accept(instance, task, request) })
    );
  }

  /** A write about a task this instance has accepted. */
  private report<Schema extends z.ZodType>(
    context: Context,
    id: string | undefined,
    schema: Schema,
    write: (task: ReturnType<ReachPath["taskIn"]>, body: z.output<Schema>, instance: Instance) => Reply,
    needsAccess = true,
  ): Reply {
    const { instance, task } = this.target(context, id);
    const body = parseJson(schema, context.body);
    if (needsAccess) this.reachpath.requireAccess(task);
    const content = JSON.stringify(body);
    const known = this.replay(context, content);
    if (known) return known;
    this.reachpath.requireHeld(instance, task);
    return this.remember(context, content, write(task, body, instance));
  }

  private async upload(context: Context, id: string | undefined): Promise<Reply> {
    const form = context.body.tooLarge ? undefined : await readForm(context.request, context.body.data);
    // From here on nothing waits, so two uploads cannot interleave.
    const { instance, task } = this.target(context, id);
    this.reachpath.requireAccess(task);
    if (!form || (form.file && form.file.size > LIMITS.fileBytes)) {
      throw new ApiError("too_large", `A file can have at most ${LIMITS.fileBytes / 1024 / 1024} MB.`);
    }
    if (!form.file) throw new ApiError("invalid", "file: must be a file.");
    const { name, sha256: declared } = parse(UploadFields, form.fields);
    if (form.file.sha256 !== declared) throw new ApiError("invalid", "sha256: does not match the file.");
    const content = JSON.stringify([name, declared]);
    const known = this.replay(context, content);
    if (known) return known;
    this.reachpath.requireHeld(instance, task);
    return this.remember(context, content, {
      status: 201,
      body: { file_id: this.reachpath.upload(task, { name, ...form.file }) },
    });
  }

  private events(context: Context, id: string | undefined): StreamReply {
    const instance = this.reachpath.instanceOf(context.computer, knownId(id));
    sameInstance(this.instance(context), instance.id);
    const last = header(context.request, HEADERS.lastEventId);
    // An id that is not ours means the plugin cannot know what it missed: send everything kept.
    const after = last === undefined ? undefined : /^\d{1,15}$/.test(last) ? Number(last) : 0;
    return {
      stream: (response) => {
        response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
        response.write(": connected\n\n");
        const listener: Listener = {
          session: instance.session,
          computer: context.computer,
          lastPingAt: this.reachpath.now(),
          send: (event) => {
            const idLine = event.id === undefined ? "" : `id: ${event.id}\n`;
            response.write(`${idLine}event: ${event.name}\ndata: ${JSON.stringify(event.data)}\n\n`);
          },
          end: () => response.end(),
          cut: () => response.destroy(),
        };
        response.on("close", () => this.reachpath.listeners.delete(listener));
        this.reachpath.listen(listener, after);
      },
    };
  }
}

// ---------------------------------------------------------------------------

const instanceMismatch = () => new ApiError("invalid", `${HEADERS.instance}: names another instance.`);

function sameInstance(instance: Instance, id: string): void {
  if (instance.id !== id) throw instanceMismatch();
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function bearer(request: IncomingMessage): string | undefined {
  return /^Bearer (\S+)$/i.exec(header(request, HEADERS.authorization) ?? "")?.[1];
}

/** An id that cannot exist gets the same answer as one that does not. */
function knownId(value: string | undefined): string {
  const id = Ulid.safeParse(value);
  if (!id.success) throw new ApiError("not_found");
  return id.data;
}

/** Says which field is wrong, never what was in it. */
function parse<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const field = issue?.path.join(".") || "request";
  if (issue?.code === "too_big" && field === "answer") {
    throw new ApiError("too_large", `The answer can have at most ${LIMITS.answerChars} characters.`);
  }
  throw new ApiError("invalid", `${field}: not valid (${issue?.code ?? "unknown"}).`);
}

function parseHeader<Schema extends z.ZodType>(schema: Schema, request: IncomingMessage, name: string): z.output<Schema> {
  const parsed = schema.safeParse(header(request, name));
  if (!parsed.success) throw new ApiError("invalid", `${name}: missing or not valid.`);
  return parsed.data;
}

function parseJson<Schema extends z.ZodType>(schema: Schema, body: Body): z.output<Schema> {
  if (body.tooLarge) throw new ApiError("too_large");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.data));
  } catch {
    throw new ApiError("invalid", "The body is not valid JSON.");
  }
  return parse(schema, value);
}

function fingerprint(context: Context, content: string): string {
  return sha256(`${context.method} ${new URL(context.request.url ?? "/", "http://127.0.0.1").pathname}\n${content}`);
}

function isOlder(version: string, minimum: string): boolean {
  const numbers = (value: string) => value.split(/[-+]/, 1)[0]?.split(".").map(Number) ?? [];
  const [mine, wanted] = [numbers(version), numbers(minimum)];
  for (let i = 0; i < 3; i += 1) {
    const difference = (mine[i] ?? 0) - (wanted[i] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/** Reads the whole body also when it will be refused, so the client gets the answer. */
async function readBody(request: IncomingMessage, limit: number): Promise<Body> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
    else chunks.length = 0;
    if (size > MAX_DRAINED_BYTES) break;
  }
  return size > limit ? { tooLarge: true } : { tooLarge: false, data: Buffer.concat(chunks) };
}

async function readForm(request: IncomingMessage, data: Buffer) {
  let form: FormData;
  try {
    const type = header(request, "Content-Type") ?? "";
    form = await new Response(new Uint8Array(data), { headers: { "Content-Type": type } }).formData();
  } catch {
    throw new ApiError("invalid", "The body is not valid multipart/form-data.");
  }
  const fields: Record<string, unknown> = {};
  let file: { size: number; sha256: string } | undefined;
  for (const [name, value] of form.entries()) {
    if (name in fields || (name === "file" && file)) throw new ApiError("invalid", "A field is repeated.");
    if (name === "file" && typeof value !== "string") {
      file = { size: value.size, sha256: sha256(new Uint8Array(await value.arrayBuffer())) };
    } else {
      fields[name] = value;
    }
  }
  return { fields, file };
}

function send(response: ServerResponse, reply: Reply): void {
  response.statusCode = reply.status;
  if (reply.body === undefined) {
    response.end();
    return;
  }
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(reply.body));
}

function sendFault(response: ServerResponse, fault: Fault, status: number): void {
  if (fault.retryAfterSeconds !== undefined) response.setHeader(HEADERS.retryAfter, String(fault.retryAfterSeconds));
  if (fault.code) send(response, { status, body: { error: { code: fault.code, message: errorMessages[fault.code] } } });
  else response.writeHead(status, { "Content-Type": "text/html" }).end("<h1>Something went wrong</h1>");
}
