/**
 * The contract between the plugin and ReachPath, version 1.
 *
 * Everything the two sides exchange is described here and nowhere else: the
 * plugin, the mock server and the contract tests all import this file.
 *
 * Requests are strict: a field that is not declared is refused, so nothing
 * extra can leave the computer unnoticed. Responses ignore unknown fields, so
 * the server can add some without breaking installed plugins.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Limits

export const LIMITS = {
  /** Character limits count UTF-16 units, the same as `string.length`. */
  taskTextChars: 20_000,
  taskTitleChars: 120,
  answerChars: 100_000,
  noteChars: 280,
  questionChars: 2_000,
  releaseReasonChars: 280,
  filesPerTask: 10,
  fileBytes: 20 * 1024 * 1024,
  /** Largest JSON body the server reads. Leaves room for a fully escaped answer. */
  jsonBodyBytes: 1024 * 1024,
  runningTasksPerSession: 1,
  queuedTasksPerSession: 20,
  requestsPerMinute: 120,
  crmQueryMinChars: 2,
  crmQueryMaxChars: 200,
  crmResultsMin: 1,
  crmResultsMax: 20,
  crmResultsDefault: 10,
  projectTasksMin: 1,
  projectTasksMax: 100,
  projectTasksDefault: 50,
  projectTaskFiles: 100,
  /** Each of the description, "done when" and the brief. */
  projectTextChars: 20_000,
  /** What a stage says about itself, and the reasons people write. */
  projectShortTextChars: 2_000,
} as const;

export const TIMING = {
  heartbeatSeconds: 30,
  /** Without a heartbeat for this long, a window shows as offline. */
  offlineSeconds: 90,
  leaseSeconds: 90,
  /** A reported permission mode counts for this long. */
  permissionModeSeconds: 90,
  /** How often to call `GET /tasks` while there is no event stream. */
  pollSeconds: 15,
  pingSeconds: 20,
  taskExpiryDefaultSeconds: 24 * 60 * 60,
  taskExpiryMinSeconds: 60 * 60,
  taskExpiryMaxSeconds: 7 * 24 * 60 * 60,
} as const;

/** Waits between attempts after a 5xx or a network failure, with the same Idempotency-Key. */
export const RETRY_DELAYS_SECONDS = [1, 2, 5, 15, 30, 60] as const;
/** Each wait varies by up to this fraction, up or down. */
export const RETRY_JITTER = 0.2;

// ---------------------------------------------------------------------------
// Paths and headers

export const API_PREFIX = "/api/plugin/v1";

const segment = encodeURIComponent;

/** Paths relative to `API_PREFIX`. */
export const paths = {
  instances: () => "/instances",
  instance: (instanceId: string) => `/instances/${segment(instanceId)}`,
  heartbeat: (instanceId: string) => `/instances/${segment(instanceId)}/heartbeat`,
  events: (instanceId: string) => `/instances/${segment(instanceId)}/events`,
  tasks: () => "/tasks",
  accept: (taskId: string) => `/tasks/${segment(taskId)}/accept`,
  progress: (taskId: string) => `/tasks/${segment(taskId)}/progress`,
  questions: (taskId: string) => `/tasks/${segment(taskId)}/questions`,
  answers: (taskId: string) => `/tasks/${segment(taskId)}/answers`,
  files: (taskId: string) => `/tasks/${segment(taskId)}/files`,
  finish: (taskId: string) => `/tasks/${segment(taskId)}/finish`,
  release: (taskId: string) => `/tasks/${segment(taskId)}/release`,
  crmSearch: () => "/crm/search",
  crmCompany: (companyId: string) => `/crm/companies/${segment(companyId)}`,
  projectTasks: () => "/projects/tasks",
  projectTask: (projectTaskId: string) => `/projects/tasks/${segment(projectTaskId)}`,
} as const;

/**
 * - `Authorization: Bearer <computer key>` on every request.
 * - `X-Plugin-Version` on every request.
 * - `X-Instance` on every request except `POST /instances`, where it may be
 *   left out. When the body also has `instance_id`, the two must be equal.
 * - `Idempotency-Key` on every POST and DELETE.
 * - `Last-Event-ID` when resuming the event stream.
 */
export const HEADERS = {
  authorization: "Authorization",
  pluginVersion: "X-Plugin-Version",
  instance: "X-Instance",
  idempotencyKey: "Idempotency-Key",
  lastEventId: "Last-Event-ID",
  retryAfter: "Retry-After",
} as const;

// ---------------------------------------------------------------------------
// Basic values

export const Ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/, "must be a ULID");
/** Lowercase hexadecimal SHA-256. Of a text: of its UTF-8 bytes. */
export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, "must be a SHA-256 in lowercase hexadecimal");
export const Timestamp = z.iso.datetime({ offset: true });
export const ComputerKey = z.string().regex(/^rpc_[A-Za-z0-9_-]{43}$/, "must be a computer key");
export const IdempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/, "must be 8 to 128 letters, digits, - or _");
export const PluginVersion = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][0-9A-Za-z.+-]{1,64})?$/, "must be a version");

export const PermissionMode = z.enum([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypassPermissions",
  "unknown",
]);
export type PermissionMode = z.infer<typeof PermissionMode>;

/** A mode Claude Code adds later is reported as `unknown`, which the server treats like `bypassPermissions`. */
export function toPermissionMode(value: unknown): PermissionMode {
  const parsed = PermissionMode.safeParse(value);
  return parsed.success ? parsed.data : "unknown";
}

export const SessionState = z.enum(["pending_owner", "connected", "ignored", "disconnected"]);
export type SessionState = z.infer<typeof SessionState>;

export const TaskState = z.enum([
  "draft",
  "pending_approval",
  "queued",
  "running",
  "waiting_in_window",
  "waiting_for_requester",
  "done",
  "failed",
  "declined",
  "cancelled",
  "expired",
  "interrupted",
]);
export type TaskState = z.infer<typeof TaskState>;

export const TaskKind = z.enum(["question", "task"]);
export type TaskKind = z.infer<typeof TaskKind>;

export const TaskOutcome = z.enum(["done", "failed", "declined"]);
export type TaskOutcome = z.infer<typeof TaskOutcome>;

export const GrantLevel = z.enum(["ask", "with_approval", "direct"]);
export type GrantLevel = z.infer<typeof GrantLevel>;

export const Person = z.object({ id: Ulid, name: z.string() });
export type Person = z.infer<typeof Person>;

export const SourceType = z.enum(["person", "email", "document", "web"]);
export type SourceType = z.infer<typeof SourceType>;

export const TaskSource = z.object({ type: SourceType, label: z.string() });
export type TaskSource = z.infer<typeof TaskSource>;

// ---------------------------------------------------------------------------
// Instances

/** `POST /instances` */
export const RegisterRequest = z.strictObject({
  instance_id: Ulid,
  /** HMAC-SHA-256 of the real project path, made with a local secret. */
  project_ref: Sha256,
  project_name: z.string().min(1).max(255),
  computer_name: z.string().min(1).max(255),
  client: z.strictObject({
    plugin: PluginVersion,
    claude_code: z.string().min(1).max(64),
    os: z.string().min(1).max(32),
  }),
  /** What the plugin knows about the channel. `unknown` until Claude Code offers a way to tell. */
  channel: z.string().min(1).max(32),
});
export type RegisterRequest = z.infer<typeof RegisterRequest>;

/** What a server can do beyond the first form of this contract. Names a plugin does not know are ignored. */
export const FEATURE_PROJECTS = "projects";

/** `200` */
export const RegisterResponse = z.object({
  session_id: Ulid,
  session_state: SessionState,
  session_name: z.string(),
  heartbeat_seconds: z.number().int().positive(),
  min_plugin: PluginVersion,
  /** Missing on older servers. A wrong form counts as missing, so that it never keeps a window out. */
  features: z.array(z.string()).optional().catch(undefined),
});
export type RegisterResponse = z.infer<typeof RegisterResponse>;

/**
 * `POST /instances/{id}/heartbeat`, answered with `204`.
 *
 * The lease of a task is extended only by a heartbeat that names it in
 * `active_task_id`. Heartbeats, closing and the event stream work in every
 * session state; all the other routes need `connected`.
 *
 * The newest mode reported by a heartbeat or an accept decides whether a
 * colleague's task may go straight to the queue. After
 * `TIMING.permissionModeSeconds` without a report, the mode is `unknown`.
 */
export const HeartbeatRequest = z.strictObject({
  active_task_id: Ulid.nullable(),
  waiting_in_window: z.boolean(),
  /** The mode right now; `unknown` when the plugin cannot tell. */
  permission_mode: PermissionMode,
});
export type HeartbeatRequest = z.infer<typeof HeartbeatRequest>;

// ---------------------------------------------------------------------------
// Tasks

export const TaskSummary = z.object({
  id: Ulid,
  kind: TaskKind,
  title: z.string(),
  requested_by: Person,
  expires_at: Timestamp,
});
export type TaskSummary = z.infer<typeof TaskSummary>;

/** `GET /tasks`: the tasks waiting to be accepted in this window. */
export const TaskListResponse = z.object({ tasks: z.array(TaskSummary) });
export type TaskListResponse = z.infer<typeof TaskListResponse>;

/** `POST /tasks/{id}/accept` */
export const AcceptRequest = z.strictObject({
  instance_id: Ulid,
  permission_mode: PermissionMode,
});
export type AcceptRequest = z.infer<typeof AcceptRequest>;

/**
 * Where given work comes from, when that is a project everyone who reads in this window may see. The names are those
 * of the moment it was given, so a later one never brings a text nobody approved.
 */
export const TaskProject = z.object({
  id: Ulid,
  title: z.string(),
  from_outside: z.boolean(),
  project: z.object({ id: Ulid, name: z.string() }),
});
export type TaskProject = z.infer<typeof TaskProject>;

/** `200`. `text` is exactly the approved text; the outside content line is added by the plugin. */
export const AcceptResponse = z.object({
  id: Ulid,
  kind: TaskKind,
  title: z.string(),
  text: z.string(),
  text_sha256: Sha256,
  requested_by: Person,
  source: TaskSource,
  expected: z.string().nullable(),
  /** Folders relative to the project; `.` is the whole project; empty means no reading. */
  read_roots: z.array(z.string()),
  lease_seconds: z.number().int().positive(),
  expires_at: Timestamp,
  /** Only facts about the task. Missing on older servers; a wrong form never keeps a task from being accepted. */
  project_task: TaskProject.nullish().catch(null),
});
export type AcceptResponse = z.infer<typeof AcceptResponse>;

/** `POST /tasks/{id}/progress`, answered with `204` */
export const ProgressRequest = z.strictObject({ note: z.string().min(1).max(LIMITS.noteChars) });
export type ProgressRequest = z.infer<typeof ProgressRequest>;

/** `POST /tasks/{id}/questions` */
export const QuestionRequest = z.strictObject({ question: z.string().min(1).max(LIMITS.questionChars) });
export type QuestionRequest = z.infer<typeof QuestionRequest>;

/** `201` */
export const QuestionResponse = z.object({ question_id: Ulid });
export type QuestionResponse = z.infer<typeof QuestionResponse>;

export const Answer = z.object({ question_id: Ulid, text: z.string(), answered_by: Person });
export type Answer = z.infer<typeof Answer>;

/** `GET /tasks/{id}/answers` */
export const AnswersResponse = z.object({ answers: z.array(Answer) });
export type AnswersResponse = z.infer<typeof AnswersResponse>;

/**
 * `POST /tasks/{id}/files`, multipart/form-data: these two fields and `file`.
 * `name` is the file's own name, without folders.
 */
export const UploadFields = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^/\\\u0000-\u001f\u007f]+$/, "must be a file name, not a path")
    .refine((name) => name !== "." && name !== "..", "must be a file name, not a path"),
  sha256: Sha256,
});
export type UploadFields = z.infer<typeof UploadFields>;

/** `201` */
export const UploadResponse = z.object({ file_id: Ulid });
export type UploadResponse = z.infer<typeof UploadResponse>;

/** `POST /tasks/{id}/finish`. An answer over the limit is refused with `too_large`. */
export const FinishRequest = z.strictObject({
  instance_id: Ulid,
  outcome: TaskOutcome,
  answer: z.string().min(1).max(LIMITS.answerChars),
  file_ids: z.array(Ulid).max(LIMITS.filesPerTask),
});
export type FinishRequest = z.infer<typeof FinishRequest>;

/** `POST /tasks/{id}/release` */
export const ReleaseRequest = z.strictObject({ reason: z.string().max(LIMITS.releaseReasonChars) });
export type ReleaseRequest = z.infer<typeof ReleaseRequest>;

/** `200`, for both finish and release. */
export const TaskStateResponse = z.object({ state: TaskState });
export type TaskStateResponse = z.infer<typeof TaskStateResponse>;

// ---------------------------------------------------------------------------
// CRM, read only

/** Query of `GET /crm/search`. */
export const CrmSearchQuery = z.strictObject({
  q: z.string().min(LIMITS.crmQueryMinChars).max(LIMITS.crmQueryMaxChars),
  limit: z.coerce.number().int().min(LIMITS.crmResultsMin).max(LIMITS.crmResultsMax).default(LIMITS.crmResultsDefault),
});
export type CrmSearchQuery = z.infer<typeof CrmSearchQuery>;

export const CompanySummary = z.object({
  id: Ulid,
  name: z.string(),
  country: z.string().nullable(),
  status: z.string(),
});
export type CompanySummary = z.infer<typeof CompanySummary>;

export const CrmSearchResponse = z.object({ companies: z.array(CompanySummary) });
export type CrmSearchResponse = z.infer<typeof CrmSearchResponse>;

export const CompanyThread = z.looseObject({ id: Ulid, subject: z.string() });
export type CompanyThread = z.infer<typeof CompanyThread>;

/**
 * `GET /crm/companies/{id}`. Only what is listed here is guaranteed; the rest
 * of the record passes through. Threads the reader may not see are left out.
 */
export const CompanyRecord = z.looseObject({ ...CompanySummary.shape, threads: z.array(CompanyThread) });
export type CompanyRecord = z.infer<typeof CompanyRecord>;

// ---------------------------------------------------------------------------
// Tasks of projects, read only

/** Query of `GET /projects/tasks`. */
export const ProjectTasksQuery = z.strictObject({
  limit: z.coerce.number().int().min(LIMITS.projectTasksMin).max(LIMITS.projectTasksMax).default(LIMITS.projectTasksDefault),
});
export type ProjectTasksQuery = z.infer<typeof ProjectTasksQuery>;

const Day = z.iso.date();
const Count = z.number().int().nonnegative();

/**
 * States and origins are plain text here: a value added later must not stop an
 * installed plugin. Today a task is `todo`, `doing`, `to_check`, `done` or
 * `dropped`; a project is `draft`, `active`, `on_hold`, `done` or `cancelled`.
 */
export const ProjectTaskSummary = z.object({
  id: Ulid,
  title: z.string(),
  state: z.string(),
  starts_on: Day.nullable(),
  due_on: Day.nullable(),
  is_blocked: z.boolean(),
  /** How many of the tasks it needs are not finished. */
  waits_for: Count,
  /** Written from a document or a message of somebody outside the organization. */
  from_outside: z.boolean(),
  project: z.object({ id: Ulid, name: z.string(), state: z.string() }),
});
export type ProjectTaskSummary = z.infer<typeof ProjectTaskSummary>;

/** `GET /projects/tasks`: the open tasks the owner of the window is responsible for, in projects that are not closed. */
export const ProjectTasksResponse = z.object({
  /** The date in the organization's time zone. */
  today: Day,
  /** All of them, also those beyond the limit. */
  total: Count,
  tasks: z.array(ProjectTaskSummary),
});
export type ProjectTasksResponse = z.infer<typeof ProjectTasksResponse>;

/**
 * `GET /projects/tasks/{id}`. One the reader may not see gets the same answer
 * as one that does not exist.
 */
export const ProjectTaskRecord = z.object({
  id: Ulid,
  title: z.string(),
  state: z.string(),
  state_reason: z.string().nullable(),
  description: z.string().nullable(),
  done_when: z.string().nullable(),
  working_days: z.number().nonnegative().nullable(),
  starts_on: Day.nullable(),
  due_on: Day.nullable(),
  due_is_fixed: z.boolean(),
  blocked_reason: z.string().nullable(),
  responsible: Person.nullable(),
  /** `person`, `brief`, `requirement` or `role`. */
  origin: z.string(),
  from_outside: z.boolean(),
  stage: z.object({ name: z.string(), goal: z.string().nullable(), done_when: z.string().nullable() }),
  waits_for: z.array(z.object({ id: Ulid, title: z.string(), state: z.string() })),
  /** Only what everyone who reads in this window may open; those of the task first. Their content is not part of the contract. */
  files: z.array(z.object({ id: Ulid, path: z.string(), bytes: Count, is_of_task: z.boolean() })),
  project: z.object({
    id: Ulid,
    name: z.string(),
    state: z.string(),
    /** `scratch`, `idea`, `document`, `funding`, `tender`, `company` or `thread`. */
    began_from: z.string(),
    starts_on: Day.nullable(),
    deadline: z.union([Day, Timestamp]).nullable(),
    /** Null when nobody wrote one. Its text is null when it cannot be read right now. */
    brief: z.object({ text: z.string().nullable(), is_whole: z.boolean(), from_outside: z.boolean() }).nullable(),
  }),
});
export type ProjectTaskRecord = z.infer<typeof ProjectTaskRecord>;

// ---------------------------------------------------------------------------
// Events, `GET /instances/{id}/events`

/**
 * Every event except `ping` has an id. Without `Last-Event-ID` the stream
 * starts with what happens next, so open it first and call `GET /tasks` after.
 */
export const eventData = {
  "task.available": z.object({ task_id: Ulid, kind: TaskKind, requested_by: Person }),
  "task.answered": z.object({ task_id: Ulid, question_id: Ulid }),
  "task.cancelled": z.object({ task_id: Ulid, reason: z.string() }),
  "session.changed": z.object({ session_state: SessionState }),
  ping: z.object({}),
} as const;
export type EventName = keyof typeof eventData;
export type EventData<Name extends EventName> = z.infer<(typeof eventData)[Name]>;

export const PluginEvent = z.discriminatedUnion("event", [
  z.object({ event: z.literal("task.available"), data: eventData["task.available"] }),
  z.object({ event: z.literal("task.answered"), data: eventData["task.answered"] }),
  z.object({ event: z.literal("task.cancelled"), data: eventData["task.cancelled"] }),
  z.object({ event: z.literal("session.changed"), data: eventData["session.changed"] }),
  z.object({ event: z.literal("ping"), data: eventData.ping }),
]);
export type PluginEvent = z.infer<typeof PluginEvent>;

// ---------------------------------------------------------------------------
// Errors

export const errorStatus = {
  key_invalid: 401,
  access_revoked: 403,
  session_not_connected: 403,
  not_found: 404,
  task_taken: 409,
  window_busy: 409,
  task_closed: 409,
  needs_owner_approval: 409,
  task_expired: 410,
  too_large: 413,
  invalid: 422,
  client_too_old: 426,
  slow_down: 429,
} as const;
export type ErrorCode = keyof typeof errorStatus;

export const ErrorCode = z.enum(Object.keys(errorStatus) as [ErrorCode, ...ErrorCode[]]);

export const ErrorBody = z.object({ error: z.object({ code: ErrorCode, message: z.string() }) });
export type ErrorBody = z.infer<typeof ErrorBody>;

/** What to say when the server's own message is missing. */
export const errorMessages: Record<ErrorCode, string> = {
  key_invalid: "This computer's key no longer works. Add the computer again in ReachPath.",
  access_revoked: "The person who asked no longer has access to this window.",
  session_not_connected: "This window is not connected. Confirm it in ReachPath first.",
  not_found: "Not found.",
  task_taken: "Already taken by another window.",
  window_busy: "This window is already working on another task. Finish or release it first.",
  task_closed: "This task is already closed.",
  needs_owner_approval: "This task needs the window owner's approval in ReachPath.",
  task_expired: "This task has expired.",
  too_large: "Too large.",
  invalid: "The request is not valid.",
  client_too_old: "Update the ReachPath plugin to continue.",
  slow_down: "Too many requests. Try again shortly.",
};
