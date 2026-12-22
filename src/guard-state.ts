// The guard's state file: one per Claude Code session, shared by the hook processes and the MCP server.
// Whoever cannot read it must assume the strictest limits.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const GUARD_VERSION = 1;

const STATES = ["accepting", "question", "task", "closing"] as const;
export type GuardStateName = (typeof STATES)[number];

export interface GuardState {
  v: typeof GUARD_VERSION;
  state: GuardStateName;
  task_id: string;
  /** Real, absolute paths. Empty means a question can read nothing. */
  read_roots: string[];
  /** As Claude Code reported it, or "unknown". */
  permission_mode: string;
  updated_at: string;
  /** Claude Code is showing a permission prompt and waits for a person. */
  waiting: boolean;
  /** The Claude Code process, parent of both the hooks and the MCP server; 0 when not known. */
  host_pid: number;
  /** While closing: the prompt whose turn was seen to stop in that process, "?" when it had no id, or "". The limits fall with the next prompt. */
  ended_prompt: string;
  /** That process no longer has this conversation open. */
  host_left: boolean;
  /** The other processes that have this conversation open, each with an `ended_prompt` of its own. */
  others: Record<string, string>;
  /** The task_accept calls let through and not answered yet. Their results tell whether the text ever arrived. */
  accept_calls: string[];
  /** The task_answers calls let through and not answered yet. */
  answer_calls: string[];
}

export type GuardRead =
  | { status: "none" }
  | { status: "ok"; state: GuardState }
  | { status: "unreadable"; reason: "corrupt" | "version" | "io" };

/** The `ended_prompt` of a window that went on to a later prompt: the question no longer limits it. */
export const DONE = "*";

const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_MS = 7 * DAY_MS;
/** Conversations stay on the disk for weeks, and forgetting that one settled its question could limit it again. */
const SETTLED_MAX_AGE_MS = 90 * DAY_MS;
/** Longer than the hook timeout, so an older lock belongs to a process that was killed. */
const LOCK_ABANDONED_MS = 10_000;
const LOCK_WAIT_MS = 3_000;

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

export function guardDir(dataDir: string): string {
  if (dataDir === "") throw new Error("no data folder");
  return join(dataDir, "guard");
}

export function guardFile(dataDir: string, sessionId: string): string {
  if (!isSessionId(sessionId)) throw new Error("invalid session id");
  return join(guardDir(dataDir), `${sessionId}.json`);
}

export function readGuardState(dataDir: string, sessionId: string): GuardRead {
  const file = guardFile(dataDir, sessionId);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return codeOf(error) === "ENOENT" ? { status: "none" } : { status: "unreadable", reason: "io" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { status: "unreadable", reason: "corrupt" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { status: "unreadable", reason: "corrupt" };
  const raw = value as Record<string, unknown>;
  if (raw["v"] !== GUARD_VERSION) return { status: "unreadable", reason: "version" };
  const { state, task_id, read_roots, permission_mode, updated_at, waiting = false, host_pid = 0, ended_prompt = "", host_left = false, others = {}, accept_calls = [], answer_calls = [] } = raw;
  if (
    !STATES.some((name) => name === state) ||
    typeof task_id !== "string" ||
    !isTextList(read_roots) ||
    !isTextList(accept_calls) ||
    !isTextList(answer_calls) ||
    typeof permission_mode !== "string" ||
    typeof updated_at !== "string" ||
    typeof waiting !== "boolean" ||
    typeof host_pid !== "number" ||
    typeof ended_prompt !== "string" ||
    typeof host_left !== "boolean" ||
    !isTextMap(others)
  ) {
    return { status: "unreadable", reason: "corrupt" };
  }
  return {
    status: "ok",
    state: {
      v: GUARD_VERSION,
      state: state as GuardStateName,
      task_id,
      read_roots,
      permission_mode,
      updated_at,
      waiting,
      host_pid,
      ended_prompt,
      host_left,
      others,
      accept_calls,
      answer_calls,
    },
  };
}

export function writeGuardState(dataDir: string, sessionId: string, state: GuardState): void {
  writeWhole(dataDir, guardFile(dataDir, sessionId), state);
}

function writeWhole(dataDir: string, target: string, value: unknown): void {
  mkdirSync(guardDir(dataDir), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    // On Windows another process holding the file for a moment makes the rename fail.
    retryWhileHeld(() => renameSync(temporary, target));
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function deleteGuardState(dataDir: string, sessionId: string): void {
  const target = guardFile(dataDir, sessionId);
  retryWhileHeld(() => rmSync(target, { force: true }));
}

/**
 * Reads, decides and writes as one step across processes.
 * The callback returns the new state, null to delete the file, or undefined to leave it.
 */
export function updateGuardState(
  dataDir: string,
  sessionId: string,
  change: (current: GuardRead) => GuardState | null | undefined,
  options: { waitMs?: number } = {},
): void {
  const lock = join(guardDir(dataDir), `${sessionId}.lock`);
  guardFile(dataDir, sessionId); // validates the id
  mkdirSync(guardDir(dataDir), { recursive: true, mode: 0o700 });
  takeLock(lock, options.waitMs ?? LOCK_WAIT_MS);
  try {
    const next = change(readGuardState(dataDir, sessionId));
    if (next === null) deleteGuardState(dataDir, sessionId);
    else if (next !== undefined) writeGuardState(dataDir, sessionId, next);
  } finally {
    retryWhileHeld(() => rmSync(lock, { force: true }));
  }
}

/** Every window whose file can be read. */
export function listGuardStates(dataDir: string): { sessionId: string; state: GuardState }[] {
  let names: string[];
  try {
    names = readdirSync(guardDir(dataDir));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const sessionId = name.endsWith(".json") ? name.slice(0, -5) : "";
    if (!isSessionId(sessionId)) return [];
    const read = readGuardState(dataDir, sessionId);
    return read.status === "ok" ? [{ sessionId, state: read.state }] : [];
  });
}

/** What is known about a session's conversation, kept beside its state and longer than it. */
export interface GuardHistory {
  /** Questions this session itself handed over or gave back. */
  tasks: string[];
  /** Questions given back from another session, as after /clear, while this conversation still holds their text. */
  left: string[];
  /** How Claude Code said the session began, or "" when it said nothing. */
  start: string;
  /** True when the conversation holds no open question that the state file does not show. */
  checked: boolean;
  /** When the session began, a question was open on this computer, so this conversation may be a copy that holds it. */
  risky: boolean;
  /** The last prompt for which a call already waited for the conversation to reach the disk. */
  waited: string;
  /** The session is over: what still comes from it says nothing about the window. */
  ended: boolean;
}

export function readHistory(dataDir: string, sessionId: string): GuardHistory {
  try {
    const raw = JSON.parse(readFileSync(historyFile(dataDir, sessionId), "utf8")) as Partial<GuardHistory> | null;
    return {
      tasks: isTextList(raw?.tasks) ? raw.tasks : [],
      left: isTextList(raw?.left) ? raw.left : [],
      start: typeof raw?.start === "string" ? raw.start : "",
      checked: raw?.checked === true,
      risky: raw?.risky === true,
      waited: typeof raw?.waited === "string" ? raw.waited : "",
      ended: raw?.ended === true,
    };
  } catch {
    return { tasks: [], left: [], start: "", checked: false, risky: false, waited: "", ended: false };
  }
}

/** Call it inside updateGuardState, whose lock also covers this file, except when the session is over. */
export function updateHistory(dataDir: string, sessionId: string, change: Partial<GuardHistory>): void {
  writeWhole(dataDir, historyFile(dataDir, sessionId), { ...readHistory(dataDir, sessionId), ...change });
}

/** The sessions whose conversation still holds a question that was given back from another one. */
export function listLeftBehind(dataDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(guardDir(dataDir));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".seen"))
    .map((name) => name.slice(0, -5))
    .filter((sessionId) => isSessionId(sessionId) && readHistory(dataDir, sessionId).left.length > 0);
}

function historyFile(dataDir: string, sessionId: string): string {
  return guardFile(dataDir, sessionId).replace(/json$/, "seen");
}

/**
 * The permission mode a session last reported, kept also when no task is open. It only tells ReachPath what the
 * window is like: no limit reads it, and its name keeps it apart from the state files.
 */
interface ModeNote {
  permission_mode: string;
  host_pid: number;
  updated_at: string;
}

const modeFile = (dataDir: string, sessionId: string) => guardFile(dataDir, sessionId).replace(/json$/, "mode");

function readModeNote(path: string): ModeNote | null {
  try {
    const { permission_mode, host_pid, updated_at } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (typeof permission_mode !== "string" || typeof host_pid !== "number" || typeof updated_at !== "string") return null;
    return Number.isNaN(Date.parse(updated_at)) ? null : { permission_mode, host_pid, updated_at };
  } catch {
    return null;
  }
}

/** Writes nothing for a session that is over, and otherwise only what changed, unless the session `begins`, which makes it the newest of its process. */
export function writePermissionMode(
  dataDir: string,
  sessionId: string,
  now: { permissionMode: string; hostPid: number; begins?: boolean },
): void {
  const path = modeFile(dataDir, sessionId);
  const before = now.begins ? null : readModeNote(path);
  if (before?.permission_mode === now.permissionMode && before.host_pid === now.hostPid) return;
  if (readHistory(dataDir, sessionId).ended) return;
  const note: ModeNote = { permission_mode: now.permissionMode, host_pid: now.hostPid, updated_at: new Date().toISOString() };
  writeWhole(dataDir, path, note);
  // The session may have ended in between.
  if (readHistory(dataDir, sessionId).ended) rmSync(path, { force: true });
}

/** Forgets the mode of a session that is over, and lets no event that comes late bring it back. */
export function endPermissionMode(dataDir: string, sessionId: string): void {
  const path = modeFile(dataDir, sessionId);
  if (!existsSync(path)) return;
  try {
    updateHistory(dataDir, sessionId, { ended: true });
  } finally {
    rmSync(path, { force: true });
  }
}

/**
 * The permission mode of the window an MCP server belongs to, with or without a task: the last one reported by the
 * newest session of its Claude Code process, or "unknown". A mode switched while the window is idle shows only at
 * its next hook, so the mode at task_accept must still be checked by itself.
 */
export function latestPermissionMode(dataDir: string, ppid: number = process.ppid): string {
  let names: string[];
  try {
    names = readdirSync(guardDir(dataDir));
  } catch {
    return "unknown";
  }
  let latest = Number.NEGATIVE_INFINITY;
  let mode = "unknown";
  for (const name of names) {
    if (!name.endsWith(".mode")) continue;
    const note = readModeNote(join(guardDir(dataDir), name));
    if (note === null || ppid <= 0 || note.host_pid !== ppid) continue;
    const at = Date.parse(note.updated_at);
    if (at > latest) mode = note.permission_mode;
    else if (at === latest && mode !== note.permission_mode) mode = "unknown";
    latest = Math.max(latest, at);
  }
  return mode;
}

/**
 * Deletes what windows closed long ago left behind. Call it when the MCP server starts.
 * A file that limits something, or cannot be read, stays whatever its age: its conversation can still be resumed.
 */
export function cleanupGuardStates(dataDir: string, now: number = Date.now()): number {
  let names: string[];
  try {
    names = readdirSync(guardDir(dataDir));
  } catch {
    return 0;
  }
  const open = listGuardStates(dataDir).map(({ state }) => state.task_id);
  let removed = 0;
  for (const name of names) {
    const path = join(guardDir(dataDir), name);
    const sessionId = name.endsWith(".json") ? name.slice(0, -5) : "";
    try {
      if (isSessionId(sessionId)) {
        const read = readGuardState(dataDir, sessionId);
        if (read.status !== "ok" || read.state.state !== "task") continue;
      }
      const { tasks, left } = name.endsWith(".seen") ? readHistory(dataDir, name.slice(0, -5)) : { tasks: [], left: [] };
      const settled = [...tasks, ...left];
      if (settled.some((id) => open.includes(id))) continue;
      if (now - statSync(path).mtimeMs <= (settled.length > 0 ? SETTLED_MAX_AGE_MS : MAX_AGE_MS)) continue;
      rmSync(path, { force: true });
      removed += 1;
    } catch {
      // Another window is cleaning up at the same time.
    }
  }
  return removed;
}

interface Lookup {
  taskId: string;
  env?: Record<string, string | undefined>;
  ppid?: number;
}

export interface FoundSession {
  sessionId: string;
  state: GuardState;
}

/** A person may take a while at the permission prompt, which comes after the hook. */
const CALL_MAX_AGE_MS = 10 * 60 * 1000;

interface CallLookup extends Lookup {
  /** What Claude Code sends as _meta["claudecode/toolUseId"]. */
  toolUseId?: string | undefined;
  now?: number;
}

/**
 * Finds the state the guard wrote for the task_accept call that the server is answering, or null when the guard
 * did not see that call. Null means: report the permission mode as "unknown" and do not show a question's text.
 */
export function findAcceptCall(dataDir: string, options: CallLookup): FoundSession | null {
  return findCall(dataDir, "accept_calls", options);
}

/** The same for a task_answers call. Null means: do not show the answers to a question. */
export function findAnswersCall(dataDir: string, options: CallLookup): FoundSession | null {
  return findCall(dataDir, "answer_calls", options);
}

/** Without the id of the call, only a recent call of this process that still waits for its answer counts. */
function findCall(dataDir: string, list: "accept_calls" | "answer_calls", options: CallLookup): FoundSession | null {
  const { toolUseId, now = Date.now() } = options;
  const calls = listGuardStates(dataDir).filter(
    ({ state }) => state.task_id === options.taskId && state.state !== "closing" && state[list].length > 0,
  );
  if (toolUseId !== undefined) return calls.find(({ state }) => toolUseId !== "" && state[list].includes(toolUseId)) ?? null;
  return ofThisProcess(calls.filter(({ state }) => now - Date.parse(state.updated_at) <= CALL_MAX_AGE_MS), options);
}

/**
 * Finds what the guard last wrote about a task in the window an MCP server belongs to. It may be left over from
 * before /clear, so it is no evidence that the guard saw the call the server is answering.
 */
export function findGuardSession(dataDir: string, options: Lookup): FoundSession | null {
  return ofThisProcess(listGuardStates(dataDir).filter(({ state }) => state.task_id === options.taskId), options);
}

/**
 * Claude Code gives a stdio server CLAUDE_CODE_SESSION_ID, but the server keeps the id it was started with: after
 * /clear the hooks report another one. The hooks therefore also write their parent process, which is the server's
 * parent too. The id counts only when no file names that process.
 */
function ofThisProcess(found: FoundSession[], { env = process.env, ppid = process.ppid }: Lookup): FoundSession | null {
  const siblings = found
    .filter((entry) => entry.state.host_pid === ppid)
    .sort((a, b) => Date.parse(b.state.updated_at) - Date.parse(a.state.updated_at));
  return siblings[0] ?? found.find((entry) => entry.sessionId === env["CLAUDE_CODE_SESSION_ID"]) ?? null;
}

/** A process id used again by another program only keeps the limits longer. */
export function isRunning(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Those of `others` that still have the question in front of them. */
export function stillLimited(others: GuardState["others"]): GuardState["others"] {
  return Object.fromEntries(Object.entries(others).filter(([pid, ended]) => ended !== DONE && isRunning(Number(pid))));
}

/**
 * Deletes what other sessions of the same Claude Code process, as before /clear, still say about a task that is over.
 * A file that also limits another window stays. The conversations still hold a question's text, and a copy of one may be
 * made later, so that is remembered.
 * `keepSession` must be the session id a hook reported: deleting the current file would free the window in mid turn.
 */
export function dropOtherSessions(dataDir: string, options: { taskId: string; keepSession: string; hostPid: number }): void {
  const { taskId, keepSession, hostPid } = options;
  if (hostPid <= 0) return;
  const matches = (state: GuardState) => state.task_id === taskId && state.host_pid === hostPid;
  for (const { sessionId, state } of listGuardStates(dataDir)) {
    if (sessionId === keepSession || !matches(state)) continue;
    updateGuardState(dataDir, sessionId, (read) => {
      if (read.status !== "ok" || !matches(read.state)) return undefined;
      // Another window is still at work in that conversation, and hands the question over itself.
      if (Object.keys(stillLimited(read.state.others)).length > 0) return { ...read.state, host_left: true };
      if (read.state.state === "question" || read.state.state === "accepting") {
        const { tasks, left } = readHistory(dataDir, sessionId);
        // The same question may have been given back there before, and accepted again since.
        updateHistory(dataDir, sessionId, {
          tasks: tasks.filter((id) => id !== taskId),
          left: [...left.filter((id) => id !== taskId), taskId],
        });
      }
      return null;
    });
  }
}

function isTextMap(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((item) => typeof item === "string");
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function takeLock(lock: string, waitMs: number): void {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      return;
    } catch (error) {
      const code = codeOf(error);
      // Windows answers EPERM or EACCES while a deleted file is still open elsewhere.
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw error;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > LOCK_ABANDONED_MS) {
        rmSync(lock, { force: true });
        continue;
      }
    } catch {
      // Released in the meantime.
    }
    if (Date.now() >= deadline) throw new Error("guard state is busy");
    sleep(5);
  }
}

function retryWhileHeld(action: () => void): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      action();
      return;
    } catch (error) {
      const code = codeOf(error);
      if (attempt >= 50 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      sleep(10);
    }
  }
}

export function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
