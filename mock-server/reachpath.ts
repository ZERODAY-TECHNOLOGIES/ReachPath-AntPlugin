import { createHash, randomBytes } from "node:crypto";
import {
  type AcceptRequest,
  type AcceptResponse,
  type Answer,
  type CompanyRecord,
  type CompanySummary,
  type CrmSearchQuery,
  type EventData,
  type EventName,
  FEATURE_PROJECTS,
  type FinishRequest,
  type GrantLevel,
  type HeartbeatRequest,
  LIMITS,
  type PermissionMode,
  type Person,
  type ProjectTaskRecord,
  type ProjectTasksQuery,
  type ProjectTasksResponse,
  type RegisterRequest,
  type RegisterResponse,
  type SessionState,
  TIMING,
  type TaskKind,
  type TaskOutcome,
  type TaskSource,
  type TaskState,
  type TaskSummary,
} from "../src/contract.ts";
import { ApiError } from "./errors.ts";
import { type TaskAction, isActive, isClosed, nextState } from "./transitions.ts";
import { ulid } from "./ulid.ts";

export type Visibility = "organization" | string[];

export interface Computer {
  id: string;
  owner: PersonRow;
  keySha256: string;
  revoked: boolean;
  /** Times of the requests in the last minute. */
  requests: number[];
  /** What each idempotency key was used for, and what it returned. */
  replies: Map<string, { fingerprint: string; reply: Reply }>;
}

export interface Reply {
  status: number;
  body?: unknown;
}

interface PersonRow extends Person {
  organizationId: string;
}

export interface Session {
  id: string;
  computer: Computer;
  projectRef: string;
  name: string;
  state: SessionState;
  readRoots: string[];
  /** The newest mode reported for this window. */
  modeReport: { mode: PermissionMode; at: number } | null;
  grants: Grant[];
  events: StoredEvent[];
}

export interface Instance {
  id: string;
  session: Session;
  client: RegisterRequest["client"];
  channel: string;
  lastHeartbeatAt: number;
  closed: boolean;
}

interface Grant {
  id: string;
  person: PersonRow;
  level: GrantLevel;
  expiresAt: number;
  revoked: boolean;
}

interface Task {
  id: string;
  session: Session;
  kind: TaskKind;
  title: string;
  text: string;
  textSha256: string;
  requestedBy: PersonRow;
  source: TaskSource;
  expected: string | null;
  state: TaskState;
  /** Outside content is the only reason this waits, so a `direct` colleague may approve it. */
  heldOnlyForContent: boolean;
  approvedBy: string | null;
  approvedSha256: string | null;
  instance: Instance | null;
  leaseUntil: number;
  outcome: TaskOutcome | null;
  answer: string | null;
  fileIds: string[];
  expiresAt: number;
  progress: string[];
  questions: Array<{ id: string; text: string; answer: Answer | null }>;
  uploads: Map<string, { name: string; size: number; sha256: string }>;
  projectTask: ProjectTask | null;
}

interface LinkedFile {
  id: string;
  path: string;
  bytes: number;
  visibleTo: Visibility;
}

interface Project {
  id: string;
  organizationId: string;
  startedBy: PersonRow;
  /** Until then it is only of the person who began it. */
  opened: boolean;
  about: Omit<ProjectTaskRecord["project"], "id">;
  files: LinkedFile[];
}

interface ProjectTask {
  id: string;
  project: Project;
  responsible: PersonRow | null;
  needs: ProjectTask[];
  files: LinkedFile[];
  about: Omit<ProjectTaskRecord, "id" | "responsible" | "waits_for" | "files" | "project">;
}

export interface NewProject {
  organizationId: string;
  startedBy: string;
  name: string;
  /** `draft` is only of the person who began it. Defaults to `active`. */
  state?: string;
  beganFrom?: string;
  startsOn?: string | null;
  deadline?: string | null;
  brief?: string | null;
  briefFromOutside?: boolean;
  files?: Array<{ path: string; bytes: number; visibleTo?: Visibility }>;
}

export interface NewProjectTask {
  projectId: string;
  title: string;
  responsibleId?: string | null;
  state?: string;
  stateReason?: string | null;
  description?: string | null;
  doneWhen?: string | null;
  workingDays?: number | null;
  startsOn?: string | null;
  dueOn?: string | null;
  dueIsFixed?: boolean;
  blockedReason?: string | null;
  origin?: string;
  fromOutside?: boolean;
  stage?: { name: string; goal?: string | null; doneWhen?: string | null };
  /** The tasks that come before it. */
  needs?: string[];
  files?: Array<{ path: string; bytes: number; visibleTo?: Visibility }>;
}

interface Company {
  organizationId: string;
  summary: CompanySummary;
  visibleTo: Visibility;
  threads: Array<{ id: string; subject: string; visibleTo: Visibility }>;
}

export interface StoredEvent {
  id: number;
  name: EventName;
  data: unknown;
}

/** An open event stream. */
export interface Listener {
  session: Session;
  computer: Computer;
  lastPingAt: number;
  send(event: { id?: number; name: EventName; data: unknown }): void;
  /** Ends the stream cleanly. */
  end(): void;
  /** Breaks the connection. */
  cut(): void;
}

const EVENTS_KEPT = 1_000;
const UNATTENDED: readonly PermissionMode[] = ["bypassPermissions", "unknown"];

export const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

const sees = (visibleTo: Visibility, person: PersonRow): boolean =>
  visibleTo === "organization" || visibleTo.includes(person.id);

/**
 * An in-memory ReachPath with the rules the real server keeps. Methods called
 * by the plugin throw `ApiError`; methods called by a test through the control
 * throw plain errors, because those are mistakes in the test.
 */
export class ReachPath {
  minPlugin = "0.1.0";
  /** False makes it a ReachPath from before projects. */
  hasProjects = true;
  readonly listeners = new Set<Listener>();
  private clockOffset = 0;
  private lastEventId = 0;
  private readonly organizations = new Set<string>();
  private readonly people = new Map<string, PersonRow>();
  private readonly computers = new Map<string, Computer>();
  private readonly sessions = new Map<string, Session>();
  private readonly instances = new Map<string, Instance>();
  private readonly tasks = new Map<string, Task>();
  private readonly companies = new Map<string, Company>();
  private readonly projects = new Map<string, Project>();
  private readonly projectTasks = new Map<string, ProjectTask>();

  // ----- time ---------------------------------------------------------------

  now(): number {
    return Date.now() + this.clockOffset;
  }

  advanceClock(seconds: number): void {
    if (!(seconds >= 0)) throw new Error("the clock only moves forward");
    this.clockOffset += seconds * 1000;
    this.tick();
  }

  /** Everything that happens because time passed. */
  tick(): void {
    const now = this.now();
    for (const task of this.tasks.values()) {
      if (isActive(task.state) && now >= task.leaseUntil) this.move(task, "lose_lease");
      else if (nextState(task.state, "expire") && now >= task.expiresAt) this.move(task, "expire");
    }
    for (const listener of this.listeners) {
      if (now - listener.lastPingAt >= TIMING.pingSeconds * 1000) {
        listener.lastPingAt = now;
        listener.send({ name: "ping", data: {} });
      }
    }
  }

  // ----- who is asking ------------------------------------------------------

  /** The computer behind a key. The key itself is never kept. */
  authenticate(key: string | undefined): Computer {
    if (key !== undefined) {
      const hash = sha256(key);
      for (const computer of this.computers.values()) {
        if (computer.keySha256 === hash && !computer.revoked) return computer;
      }
    }
    throw new ApiError("key_invalid");
  }

  countRequest(computer: Computer): void {
    const now = this.now();
    computer.requests = computer.requests.filter((time) => now - time < 60_000);
    const oldest = computer.requests[0];
    if (oldest !== undefined && computer.requests.length >= LIMITS.requestsPerMinute) {
      throw new ApiError("slow_down", undefined, Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000)));
    }
    computer.requests.push(now);
  }

  instanceOf(computer: Computer, instanceId: string): Instance {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.session.computer !== computer || instance.closed) throw new ApiError("not_found");
    return instance;
  }

  requireConnected(instance: Instance): void {
    if (instance.session.state !== "connected") throw new ApiError("session_not_connected");
  }

  // ----- instances ----------------------------------------------------------

  register(computer: Computer, request: RegisterRequest): RegisterResponse {
    const known = this.instances.get(request.instance_id);
    if (known && known.session.computer !== computer) throw new ApiError("not_found");
    if (known && known.session.projectRef !== request.project_ref) {
      throw new ApiError("invalid", "This instance belongs to another project.");
    }
    const session = known?.session ?? this.sessionFor(computer, request);
    this.instances.set(request.instance_id, {
      id: request.instance_id,
      session,
      client: request.client,
      channel: request.channel,
      lastHeartbeatAt: this.now(),
      closed: false,
    });
    return {
      session_id: session.id,
      session_state: session.state,
      session_name: session.name,
      heartbeat_seconds: TIMING.heartbeatSeconds,
      min_plugin: this.minPlugin,
      ...(this.hasProjects ? { features: [FEATURE_PROJECTS] } : {}),
    };
  }

  private sessionFor(computer: Computer, request: RegisterRequest): Session {
    for (const session of this.sessions.values()) {
      if (session.computer === computer && session.projectRef === request.project_ref) return session;
    }
    const session: Session = {
      id: this.newId(),
      computer,
      projectRef: request.project_ref,
      name: request.project_name,
      state: "pending_owner",
      readRoots: [],
      modeReport: null,
      grants: [],
      events: [],
    };
    this.sessions.set(session.id, session);
    return session;
  }

  heartbeat(instance: Instance, request: HeartbeatRequest): void {
    const task = request.active_task_id === null ? undefined : this.taskIn(instance.session, request.active_task_id);
    instance.lastHeartbeatAt = this.now();
    this.reportMode(instance.session, request.permission_mode);
    // A task that ended meanwhile is not an error: its event may still be on the way.
    if (!task || task.instance?.id !== instance.id || !isActive(task.state)) return;
    task.leaseUntil = this.now() + TIMING.leaseSeconds * 1000;
    if (request.waiting_in_window && task.state === "running") this.move(task, "wait_in_window");
    if (!request.waiting_in_window && task.state === "waiting_in_window") this.move(task, "resume");
  }

  /** Repeating it is fine, but only for the computer that started the instance. */
  closeInstance(computer: Computer, instanceId: string): void {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.session.computer !== computer) throw new ApiError("not_found");
    instance.closed = true;
  }

  // ----- tasks --------------------------------------------------------------

  listTasks(instance: Instance): TaskSummary[] {
    return [...this.tasks.values()]
      .filter((task) => task.session === instance.session && task.state === "queued" && this.hasAccess(task))
      .map((task) => ({
        id: task.id,
        kind: task.kind,
        title: task.title,
        requested_by: publicPerson(task.requestedBy),
        expires_at: new Date(task.expiresAt).toISOString(),
      }));
  }

  /** The same answer for a task that does not exist and for one that belongs elsewhere. */
  taskIn(session: Session, taskId: string): Task {
    const task = this.tasks.get(taskId);
    if (!task || task.session !== session || task.state === "draft") throw new ApiError("not_found");
    return task;
  }

  requireAccess(task: Task): void {
    if (!this.hasAccess(task)) throw new ApiError("access_revoked");
  }

  accept(instance: Instance, task: Task, request: AcceptRequest): AcceptResponse {
    const { session } = instance;
    this.reportMode(session, request.permission_mode);
    if (task.state === "expired") throw new ApiError("task_expired");
    if (isClosed(task.state)) throw new ApiError("task_closed");
    if (task.state === "pending_approval") throw new ApiError("needs_owner_approval");
    if (isActive(task.state)) {
      if (task.instance?.id !== instance.id) throw new ApiError("task_taken");
      return this.accepted(task);
    }
    const changedSinceApproval = task.approvedSha256 !== null && task.approvedSha256 !== task.textSha256;
    if (changedSinceApproval || this.modeNeedsOwner(task, request.permission_mode)) {
      task.heldOnlyForContent = false;
      task.approvedBy = null;
      task.approvedSha256 = null;
      this.move(task, "hold");
      throw new ApiError("needs_owner_approval");
    }
    for (const other of this.tasks.values()) {
      if (other.session === session && isActive(other.state)) {
        throw new ApiError("window_busy");
      }
    }
    this.move(task, "accept");
    task.instance = instance;
    task.leaseUntil = this.now() + TIMING.leaseSeconds * 1000;
    return this.accepted(task);
  }

  private accepted(task: Task): AcceptResponse {
    const from = task.projectTask;
    const isShown = this.hasProjects && from !== null && this.mayReadProject(task.session, from.project);
    return {
      id: task.id,
      kind: task.kind,
      title: task.title,
      text: task.text,
      text_sha256: task.textSha256,
      requested_by: publicPerson(task.requestedBy),
      source: task.source,
      expected: task.expected,
      read_roots: task.session.readRoots,
      lease_seconds: TIMING.leaseSeconds,
      expires_at: new Date(task.expiresAt).toISOString(),
      ...(isShown
        ? {
            project_task: {
              id: from.id,
              title: from.about.title,
              from_outside: from.about.from_outside,
              project: { id: from.project.id, name: from.project.about.name },
            },
          }
        : {}),
    };
  }

  /** Only the instance that accepted a task may report about it, and only while it is active. */
  requireHeld(instance: Instance, task: Task): void {
    if (task.state === "expired") throw new ApiError("task_expired");
    if (isClosed(task.state)) throw new ApiError("task_closed");
    if (!isActive(task.state)) throw new ApiError("invalid", "Accept this task before reporting about it.");
    if (task.instance?.id !== instance.id) throw new ApiError("task_taken");
  }

  progress(task: Task, note: string): void {
    task.progress.push(note);
  }

  ask(task: Task, question: string): string {
    this.resume(task);
    this.move(task, "ask_requester");
    const id = this.newId();
    task.questions.push({ id, text: question, answer: null });
    return id;
  }

  answers(task: Task): Answer[] {
    return task.questions.flatMap((question) => (question.answer ? [question.answer] : []));
  }

  upload(task: Task, file: { name: string; size: number; sha256: string }): string {
    if (task.uploads.size >= LIMITS.filesPerTask) {
      throw new ApiError("too_large", `A task can have at most ${LIMITS.filesPerTask} files.`);
    }
    const id = this.newId();
    task.uploads.set(id, file);
    return id;
  }

  finish(task: Task, request: FinishRequest): TaskState {
    if (request.file_ids.some((id) => !task.uploads.has(id))) {
      throw new ApiError("invalid", "A file was not uploaded for this task.");
    }
    this.resume(task);
    this.move(task, `finish_${request.outcome}`);
    task.outcome = request.outcome;
    task.answer = request.answer;
    task.fileIds = [...new Set(request.file_ids)];
    return task.state;
  }

  release(task: Task): TaskState {
    this.resume(task);
    this.move(task, task.kind === "question" ? "release_question" : "release_task");
    task.instance = null;
    if (task.kind === "task") task.outcome = "declined";
    return task.state;
  }

  /** A window that reports something is no longer waiting. */
  private resume(task: Task): void {
    if (task.state !== "running") this.move(task, "resume");
  }

  private move(task: Task, action: TaskAction): void {
    const next = nextState(task.state, action);
    if (!next) throw new Error(`a task that is ${task.state} cannot ${action}`);
    task.state = next;
    if (next === "queued") {
      this.publish(task.session, "task.available", {
        task_id: task.id,
        kind: task.kind,
        requested_by: publicPerson(task.requestedBy),
      });
    }
  }

  private reportMode(session: Session, mode: PermissionMode): void {
    session.modeReport = { mode, at: this.now() };
  }

  /** An old report says nothing about now. */
  private modeOf(session: Session): PermissionMode {
    const { modeReport } = session;
    const recent = modeReport && this.now() - modeReport.at < TIMING.permissionModeSeconds * 1000;
    return recent ? modeReport.mode : "unknown";
  }

  private modeNeedsOwner(task: Task, mode: PermissionMode): boolean {
    const owner = task.session.computer.owner;
    return (
      task.kind === "task" &&
      task.requestedBy !== owner &&
      task.approvedBy !== owner.id &&
      UNATTENDED.includes(mode)
    );
  }

  private levelOf(session: Session, person: PersonRow): GrantLevel | "owner" | undefined {
    if (person === session.computer.owner) return "owner";
    return session.grants.findLast(
      (grant) => grant.person === person && !grant.revoked && grant.expiresAt > this.now(),
    )?.level;
  }

  private hasAccess(task: Task): boolean {
    const level = this.levelOf(task.session, task.requestedBy);
    return level !== undefined && (task.kind === "question" || level !== "ask");
  }

  // ----- CRM ----------------------------------------------------------------

  /**
   * The people who must all be allowed to see a result. The rule follows the
   * window, not the instance, so a second instance is not a way around it.
   */
  private readers(session: Session): PersonRow[] {
    const { owner } = session.computer;
    const active = [...this.tasks.values()].filter((task) => task.session === session && isActive(task.state));
    return [owner, ...active.map((task) => task.requestedBy)];
  }

  searchCompanies(instance: Instance, query: CrmSearchQuery): CompanySummary[] {
    const readers = this.readers(instance.session);
    const wanted = query.q.toLowerCase();
    return [...this.companies.values()]
      .filter((company) => canRead(company, readers) && company.summary.name.toLowerCase().includes(wanted))
      .map((company) => company.summary)
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .slice(0, query.limit);
  }

  company(instance: Instance, companyId: string): CompanyRecord {
    const readers = this.readers(instance.session);
    const company = this.companies.get(companyId);
    if (!company || !canRead(company, readers)) throw new ApiError("not_found");
    return {
      ...company.summary,
      threads: company.threads
        .filter((thread) => readers.every((reader) => sees(thread.visibleTo, reader)))
        .map(({ id, subject }) => ({ id, subject })),
    };
  }

  // ----- projects -----------------------------------------------------------

  /** Whether anybody but the owner may use this window now, or asked for what runs in it. */
  private isShared(session: Session): boolean {
    const now = this.now();
    return (
      session.grants.some((grant) => !grant.revoked && grant.expiresAt > now) ||
      this.readers(session).some((reader) => reader !== session.computer.owner)
    );
  }

  /** What only the owner sees stays out of a window that somebody else can ask: the conversation remembers it. */
  private mayReadProject(session: Session, project: Project): boolean {
    return (
      this.readers(session).every(
        (reader) => reader.organizationId === project.organizationId && (project.opened || project.startedBy === reader),
      ) && (project.opened || !this.isShared(session))
    );
  }

  private filesFor(session: Session, files: LinkedFile[], isOfTask: boolean): ProjectTaskRecord["files"] {
    const readers = this.readers(session);
    const isShared = this.isShared(session);
    return files
      .filter((file) => readers.every((reader) => sees(file.visibleTo, reader)) && (file.visibleTo === "organization" || !isShared))
      .map(({ id, path, bytes }) => ({ id, path, bytes, is_of_task: isOfTask }));
  }

  listProjectTasks(instance: Instance, query: ProjectTasksQuery): ProjectTasksResponse {
    const { session } = instance;
    const open = [...this.projectTasks.values()]
      .filter(
        (task) =>
          task.responsible === session.computer.owner &&
          !isOver(task.about.state) &&
          !["done", "cancelled"].includes(task.project.about.state) &&
          this.mayReadProject(session, task.project),
      )
      .sort((a, b) => compare(a.about.due_on ?? "9999", b.about.due_on ?? "9999") || compare(a.id, b.id));
    return {
      today: new Date(this.now()).toISOString().slice(0, 10),
      total: open.length,
      tasks: open.slice(0, query.limit).map(({ id, about, needs, project }) => ({
        id,
        title: about.title,
        state: about.state,
        starts_on: about.starts_on,
        due_on: about.due_on,
        is_blocked: about.blocked_reason !== null,
        waits_for: needs.filter((task) => !isOver(task.about.state)).length,
        from_outside: about.from_outside,
        project: { id: project.id, name: project.about.name, state: project.about.state },
      })),
    };
  }

  projectTask(instance: Instance, projectTaskId: string): ProjectTaskRecord {
    const { session } = instance;
    const task = this.projectTasks.get(projectTaskId);
    if (!task || !this.mayReadProject(session, task.project)) throw new ApiError("not_found");
    const { project } = task;
    return {
      id: task.id,
      ...task.about,
      responsible: task.responsible && publicPerson(task.responsible),
      waits_for: task.needs.map(({ id, about }) => ({ id, title: about.title, state: about.state })),
      files: [...this.filesFor(session, task.files, true), ...this.filesFor(session, project.files, false)].slice(
        0,
        LIMITS.projectTaskFiles,
      ),
      project: { id: project.id, ...project.about },
    };
  }

  // ----- events -------------------------------------------------------------

  private publish<Name extends EventName>(session: Session, name: Name, data: EventData<Name>): void {
    this.lastEventId += 1;
    const event: StoredEvent = { id: this.lastEventId, name, data };
    session.events.push(event);
    if (session.events.length > EVENTS_KEPT) session.events.shift();
    for (const listener of this.listeners) if (listener.session === session) this.deliver(listener, event);
  }

  /** Starts a stream; with the id of the last event seen, sends what was missed. */
  listen(listener: Listener, afterEventId: number | undefined): void {
    this.listeners.add(listener);
    if (afterEventId === undefined) return;
    for (const event of listener.session.events) {
      if (event.id > afterEventId && !this.isStale(event)) this.deliver(listener, event);
    }
  }

  private deliver(listener: Listener, event: StoredEvent): void {
    if (listener.session.state !== "connected" && event.name !== "session.changed") return;
    listener.send(event);
  }

  private isStale(event: StoredEvent): boolean {
    if (event.name !== "task.available") return false;
    const task = this.tasks.get((event.data as EventData<"task.available">).task_id);
    return !task || task.state !== "queued" || !this.hasAccess(task);
  }

  // ----- control: what people do in ReachPath --------------------------------

  createOrganization(): { id: string } {
    const id = this.newId();
    this.organizations.add(id);
    return { id };
  }

  createPerson(input: { organizationId: string; name: string }): Person {
    if (!this.organizations.has(input.organizationId)) throw new Error("no such organization");
    const person: PersonRow = { id: this.newId(), name: input.name, organizationId: input.organizationId };
    this.people.set(person.id, person);
    return publicPerson(person);
  }

  createComputer(input: { personId: string }): { id: string; key: string } {
    const key = `rpc_${randomBytes(32).toString("base64url")}`;
    const computer: Computer = {
      id: this.newId(),
      owner: find(this.people, input.personId, "person"),
      keySha256: sha256(key),
      revoked: false,
      requests: [],
      replies: new Map(),
    };
    this.computers.set(computer.id, computer);
    return { id: computer.id, key };
  }

  revokeComputer(computerId: string): void {
    const computer = find(this.computers, computerId, "computer");
    computer.revoked = true;
    for (const listener of this.listeners) if (listener.computer === computer) listener.end();
  }

  setSessionState(sessionId: string, state: SessionState): void {
    const session = find(this.sessions, sessionId, "session");
    if (session.state === state) return;
    session.state = state;
    this.publish(session, "session.changed", { session_state: state });
  }

  /** `permissionMode` counts as a report made now, for tests without a running plugin. */
  configureSession(sessionId: string, settings: { readRoots?: string[]; permissionMode?: PermissionMode }): void {
    const session = find(this.sessions, sessionId, "session");
    if (settings.readRoots) session.readRoots = [...settings.readRoots];
    if (settings.permissionMode) this.reportMode(session, settings.permissionMode);
  }

  createGrant(input: { sessionId: string; personId: string; level: GrantLevel; expiresInSeconds?: number }): { id: string } {
    const session = find(this.sessions, input.sessionId, "session");
    const person = find(this.people, input.personId, "person");
    if (person.organizationId !== session.computer.owner.organizationId) throw new Error("not in the same organization");
    const grant: Grant = {
      id: this.newId(),
      person,
      level: input.level,
      expiresAt: input.expiresInSeconds === undefined ? Infinity : this.now() + input.expiresInSeconds * 1000,
      revoked: false,
    };
    session.grants.push(grant);
    return { id: grant.id };
  }

  revokeGrant(grantId: string): void {
    for (const session of this.sessions.values()) {
      const grant = session.grants.find((candidate) => candidate.id === grantId);
      if (grant) {
        grant.revoked = true;
        return;
      }
    }
    throw new Error("no such grant");
  }

  createTask(input: {
    sessionId: string;
    requestedBy: string;
    kind: TaskKind;
    title?: string;
    text?: string;
    source?: TaskSource;
    expected?: string | null;
    tainted?: boolean;
    typedByPerson?: boolean;
    expiresInSeconds?: number;
    projectTaskId?: string;
  }): { id: string; state: TaskState } {
    const session = find(this.sessions, input.sessionId, "session");
    const requestedBy = find(this.people, input.requestedBy, "person");
    const title = input.title ?? "Demo task";
    const text = input.text ?? "Describe this project in one sentence.";
    const expiresIn = input.expiresInSeconds ?? TIMING.taskExpiryDefaultSeconds;
    const level = this.levelOf(session, requestedBy);
    const queued = [...this.tasks.values()].filter((task) => task.session === session && nextState(task.state, "expire"));

    if (session.state !== "connected") throw new Error("the window is not connected");
    if (!level || (input.kind === "task" && level === "ask")) throw new Error("this person may not ask for that");
    if (title.length > LIMITS.taskTitleChars || text.length > LIMITS.taskTextChars) throw new Error("the text is too long");
    if (expiresIn < TIMING.taskExpiryMinSeconds || expiresIn > TIMING.taskExpiryMaxSeconds) throw new Error("expiry out of range");
    if (queued.length >= LIMITS.queuedTasksPerSession) throw new Error("the queue of this window is full");

    const source = input.source ?? { type: "person", label: requestedBy.name };
    const tainted = input.tainted ?? source.type !== "person";
    const allowedByLevel =
      input.kind === "question" ||
      level === "owner" ||
      (level === "direct" && !UNATTENDED.includes(this.modeOf(session)));
    const typed = input.typedByPerson ?? true;
    const task: Task = {
      id: this.newId(),
      session,
      kind: input.kind,
      title,
      text,
      textSha256: sha256(text),
      requestedBy,
      source,
      expected: input.expected ?? null,
      state: "draft",
      heldOnlyForContent: tainted && typed && allowedByLevel,
      approvedBy: null,
      approvedSha256: null,
      instance: null,
      leaseUntil: 0,
      outcome: null,
      answer: null,
      fileIds: [],
      expiresAt: this.now() + expiresIn * 1000,
      progress: [],
      questions: [],
      uploads: new Map(),
      projectTask: input.projectTaskId === undefined ? null : find(this.projectTasks, input.projectTaskId, "project task"),
    };
    this.tasks.set(task.id, task);
    this.move(task, typed && !tainted && allowedByLevel ? "queue" : "hold");
    return { id: task.id, state: task.state };
  }

  approveTask(taskId: string, personId: string): void {
    const task = find(this.tasks, taskId, "task");
    const level = this.levelOf(task.session, find(this.people, personId, "person"));
    if (level !== "owner" && !(level === "direct" && task.heldOnlyForContent)) throw new Error("this person may not approve it");
    task.approvedBy = personId;
    task.approvedSha256 = task.textSha256;
    this.move(task, "approve");
  }

  rejectTask(taskId: string): void {
    this.move(find(this.tasks, taskId, "task"), "reject");
  }

  /** Changes the text behind the back of whoever approved it. */
  changeTaskText(taskId: string, text: string): void {
    const task = find(this.tasks, taskId, "task");
    task.text = text;
    task.textSha256 = sha256(text);
  }

  cancelTask(taskId: string, personId: string, reason: string): void {
    const task = find(this.tasks, taskId, "task");
    if (personId !== task.requestedBy.id && personId !== task.session.computer.owner.id) {
      throw new Error("this person may not cancel it");
    }
    this.move(task, "cancel");
    this.publish(task.session, "task.cancelled", { task_id: task.id, reason });
  }

  answerQuestion(questionId: string, personId: string, text: string): void {
    const person = find(this.people, personId, "person");
    for (const task of this.tasks.values()) {
      const question = task.questions.find((candidate) => candidate.id === questionId);
      if (!question) continue;
      question.answer = { question_id: question.id, text, answered_by: publicPerson(person) };
      if (task.state === "waiting_for_requester" && task.questions.every(({ answer }) => answer)) this.move(task, "resume");
      this.publish(task.session, "task.answered", { task_id: task.id, question_id: question.id });
      return;
    }
    throw new Error("no such question");
  }

  createCompany(input: {
    organizationId: string;
    name: string;
    country?: string | null;
    status?: string;
    visibleTo?: Visibility;
    threads?: Array<{ subject: string; visibleTo?: Visibility }>;
  }): { id: string } {
    if (!this.organizations.has(input.organizationId)) throw new Error("no such organization");
    const id = this.newId();
    this.companies.set(id, {
      organizationId: input.organizationId,
      summary: { id, name: input.name, country: input.country ?? null, status: input.status ?? "lead" },
      visibleTo: input.visibleTo ?? "organization",
      threads: (input.threads ?? []).map(({ subject, visibleTo }) => ({
        id: this.newId(),
        subject,
        visibleTo: visibleTo ?? "organization",
      })),
    });
    return { id };
  }

  createProject(input: NewProject): { id: string } {
    const startedBy = find(this.people, input.startedBy, "person");
    if (startedBy.organizationId !== input.organizationId) throw new Error("not in the same organization");
    const id = this.newId();
    const state = input.state ?? "active";
    const brief = input.brief ?? null;
    this.projects.set(id, {
      id,
      organizationId: input.organizationId,
      startedBy,
      opened: state !== "draft",
      about: {
        name: input.name,
        state,
        began_from: input.beganFrom ?? "scratch",
        starts_on: input.startsOn ?? null,
        deadline: input.deadline ?? null,
        brief:
          brief === null
            ? null
            : {
                text: brief.slice(0, LIMITS.projectTextChars),
                is_whole: brief.length <= LIMITS.projectTextChars,
                from_outside: input.briefFromOutside ?? false,
              },
      },
      files: this.linked(input.files),
    });
    return { id };
  }

  createProjectTask(input: NewProjectTask): { id: string } {
    const project = find(this.projects, input.projectId, "project");
    const id = this.newId();
    this.projectTasks.set(id, {
      id,
      project,
      responsible: input.responsibleId ? find(this.people, input.responsibleId, "person") : null,
      needs: (input.needs ?? []).map((before) => find(this.projectTasks, before, "project task")),
      files: this.linked(input.files),
      about: {
        title: input.title,
        state: input.state ?? "todo",
        state_reason: input.stateReason ?? null,
        description: input.description ?? null,
        done_when: input.doneWhen ?? null,
        working_days: input.workingDays ?? null,
        starts_on: input.startsOn ?? null,
        due_on: input.dueOn ?? null,
        due_is_fixed: input.dueIsFixed ?? false,
        blocked_reason: input.blockedReason ?? null,
        origin: input.origin ?? "person",
        from_outside: input.fromOutside ?? false,
        stage: { name: input.stage?.name ?? "Demo stage", goal: input.stage?.goal ?? null, done_when: input.stage?.doneWhen ?? null },
      },
    });
    return { id };
  }

  /** Opening a draft shows it to everybody; nothing makes it a draft again. */
  setProjectState(projectId: string, state: string): void {
    const project = find(this.projects, projectId, "project");
    if (project.about.state === "draft" && state === "active") project.opened = true;
    project.about.state = state;
  }

  private linked(files: NewProject["files"] = []): LinkedFile[] {
    return files.map(({ path, bytes, visibleTo }) => ({ id: this.newId(), path, bytes, visibleTo: visibleTo ?? "organization" }));
  }

  getTask(taskId: string) {
    this.tick();
    const task = find(this.tasks, taskId, "task");
    return {
      id: task.id,
      state: task.state,
      outcome: task.outcome,
      answer: task.answer,
      fileIds: [...task.fileIds],
      progress: [...task.progress],
      questions: task.questions.map(({ id, text }) => ({ id, text })),
      instanceId: task.instance?.id ?? null,
      uploads: [...task.uploads].map(([id, upload]) => ({ id, ...upload })),
    };
  }

  getSession(sessionId: string) {
    const session = find(this.sessions, sessionId, "session");
    const open = [...this.instances.values()].filter((instance) => instance.session === session && !instance.closed);
    return {
      id: session.id,
      name: session.name,
      state: session.state,
      ownerId: session.computer.owner.id,
      permissionMode: this.modeOf(session),
      online: open.some((instance) => this.now() - instance.lastHeartbeatAt < TIMING.offlineSeconds * 1000),
      instances: open.map(({ id, client, channel }) => ({ id, client, channel })),
    };
  }

  listSessions() {
    return [...this.sessions.keys()].map((id) => this.getSession(id));
  }

  private newId(): string {
    return ulid(this.now());
  }
}

function canRead(company: Company, readers: PersonRow[]): boolean {
  return readers.every((reader) => reader.organizationId === company.organizationId && sees(company.visibleTo, reader));
}

const isOver = (state: string): boolean => state === "done" || state === "dropped";

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const publicPerson = ({ id, name }: PersonRow): Person => ({ id, name });

function find<T>(map: Map<string, T>, id: string, what: string): T {
  const found = map.get(id);
  if (!found) throw new Error(`no such ${what}`);
  return found;
}
