import type {
  GrantLevel,
  Person,
  SessionState,
  SourceType,
  TaskKind,
  TaskOutcome,
  TaskState,
} from "../../src/contract.ts";

type Awaitable<T> = T | Promise<T>;

/** Who may see a company or a thread: everyone in the organization, or these people. */
export type Visibility = "organization" | string[];

export interface NewTask {
  sessionId: string;
  requestedBy: string;
  kind: TaskKind;
  title?: string;
  text?: string;
  source?: { type: SourceType; label: string };
  expected?: string | null;
  /** The agent read outside content before asking. Defaults to true when the source is not a person. */
  tainted?: boolean;
  /** A person wrote the request in the current conversation. Defaults to true. */
  typedByPerson?: boolean;
  expiresInSeconds?: number;
}

export interface TaskView {
  id: string;
  state: TaskState;
  outcome: TaskOutcome | null;
  answer: string | null;
  fileIds: string[];
  progress: string[];
  questions: Array<{ id: string; text: string }>;
}

export interface NewCompany {
  organizationId: string;
  name: string;
  country?: string | null;
  status?: string;
  visibleTo?: Visibility;
  threads?: Array<{ subject: string; visibleTo?: Visibility }>;
}

export interface NewProject {
  organizationId: string;
  startedBy: string;
  name: string;
  /** `draft` is only of the person who began it. Defaults to `active`. */
  state?: "draft" | "active" | "on_hold" | "done" | "cancelled";
  startsOn?: string;
  deadline?: string;
  brief?: string;
  files?: Array<{ path: string; bytes: number }>;
}

export interface NewProjectTask {
  projectId: string;
  title: string;
  responsibleId?: string;
  state?: "todo" | "doing" | "to_check" | "done" | "dropped";
  stateReason?: string;
  description?: string;
  doneWhen?: string;
  workingDays?: number;
  startsOn?: string;
  dueOn?: string;
  dueIsFixed?: boolean;
  blockedReason?: string;
  origin?: "person" | "brief" | "requirement" | "role";
  fromOutside?: boolean;
  stage?: { name: string; goal?: string; doneWhen?: string };
  /** The tasks that come before it. */
  needs?: string[];
  files?: Array<{ path: string; bytes: number }>;
}

/**
 * What the contract suite needs in order to prepare data and to play the
 * people who work in ReachPath. The mock's `control` already has this shape;
 * the real application implements it over its own test database.
 */
export interface ContractAdapter {
  createOrganization(): Awaitable<{ id: string }>;
  createPerson(input: { organizationId: string; name: string }): Awaitable<Person>;
  /** The key is returned once, as in the application. */
  createComputer(input: { personId: string }): Awaitable<{ id: string; key: string }>;
  revokeComputer(computerId: string): Awaitable<void>;

  setSessionState(sessionId: string, state: SessionState): Awaitable<void>;
  configureSession(sessionId: string, settings: { readRoots: string[] }): Awaitable<void>;

  createGrant(input: {
    sessionId: string;
    personId: string;
    level: GrantLevel;
    expiresInSeconds?: number;
  }): Awaitable<{ id: string }>;
  revokeGrant(grantId: string): Awaitable<void>;

  createTask(input: NewTask): Awaitable<{ id: string; state: TaskState }>;
  approveTask(taskId: string, personId: string): Awaitable<void>;
  cancelTask(taskId: string, personId: string, reason: string): Awaitable<void>;
  answerQuestion(questionId: string, personId: string, text: string): Awaitable<void>;
  getTask(taskId: string): Awaitable<TaskView>;

  createCompany(input: NewCompany): Awaitable<{ id: string }>;

  createProject(input: NewProject): Awaitable<{ id: string }>;
  createProjectTask(input: NewProjectTask): Awaitable<{ id: string }>;

  /** Moves the server's clock forward. Without it, the tests about time are skipped. */
  advanceClock?(seconds: number): Awaitable<void>;
}

export interface ContractTarget {
  /** Origin of the server, without `/api/plugin/v1`. */
  baseUrl: string;
  adapter: ContractAdapter;
  close(): Awaitable<void>;
}
