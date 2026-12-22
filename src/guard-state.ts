// The guard's state file: one per Claude Code session, shared by the hook processes and the MCP server.
// Whoever cannot read it must assume the strictest limits.
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  /** While closing: the prompt whose turn was seen to stop, or "". The limits fall with the next prompt. */
  ended_prompt: string;
  /** The task_accept calls let through, whose results tell whether the text ever arrived. */
  accept_calls: string[];
}

export type GuardRead =
  | { status: "none" }
  | { status: "ok"; state: GuardState }
  | { status: "unreadable"; reason: "corrupt" | "version" | "io" };

const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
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
  const { state, task_id, read_roots, permission_mode, updated_at, waiting = false, host_pid = 0, ended_prompt = "", accept_calls = [] } = raw;
  if (
    !STATES.some((name) => name === state) ||
    typeof task_id !== "string" ||
    !isTextList(read_roots) ||
    !isTextList(accept_calls) ||
    typeof permission_mode !== "string" ||
    typeof updated_at !== "string" ||
    typeof waiting !== "boolean" ||
    typeof host_pid !== "number" ||
    typeof ended_prompt !== "string"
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
      accept_calls,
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

/** Task ids already settled for a session: accepted by it, inherited by it, or known not to be in its conversation. */
export function readSeen(dataDir: string, sessionId: string): string[] {
  try {
    const value: unknown = JSON.parse(readFileSync(seenFile(dataDir, sessionId), "utf8"));
    return isTextList(value) ? value : [];
  } catch {
    return [];
  }
}

export function addSeen(dataDir: string, sessionId: string, taskIds: readonly string[]): void {
  const seen = readSeen(dataDir, sessionId);
  const added = taskIds.filter((id) => !seen.includes(id));
  if (added.length > 0) writeWhole(dataDir, seenFile(dataDir, sessionId), [...seen, ...added]);
}

function seenFile(dataDir: string, sessionId: string): string {
  return guardFile(dataDir, sessionId).replace(/json$/, "seen");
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
  let removed = 0;
  for (const name of names) {
    const path = join(guardDir(dataDir), name);
    const sessionId = name.endsWith(".json") ? name.slice(0, -5) : "";
    try {
      if (isSessionId(sessionId)) {
        const read = readGuardState(dataDir, sessionId);
        if (read.status !== "ok" || read.state.state !== "task") continue;
      }
      if (now - statSync(path).mtimeMs <= MAX_AGE_MS) continue;
      rmSync(path, { force: true });
      removed += 1;
    } catch {
      // Another window is cleaning up at the same time.
    }
  }
  return removed;
}

/**
 * Finds the state file of the window an MCP server belongs to, or null when that is not certain.
 *
 * Claude Code gives a stdio server CLAUDE_CODE_SESSION_ID, but the server keeps the id it was started with:
 * after /clear, and sometimes after --continue, the hooks report another one. The hooks therefore also write
 * their parent process, which is the server's parent too. Null means: report the permission mode as "unknown"
 * and do not hand a question's text to the model.
 */
export function findGuardSession(
  dataDir: string,
  options: { taskId?: string; env?: Record<string, string | undefined>; ppid?: number } = {},
): { sessionId: string; state: GuardState } | null {
  const env = options.env ?? process.env;
  const ppid = options.ppid ?? process.ppid;
  const found = listGuardStates(dataDir).filter(({ state }) => options.taskId === undefined || state.task_id === options.taskId);
  const own = found.find((entry) => entry.sessionId === env["CLAUDE_CODE_SESSION_ID"]);
  if (own) return own;
  const siblings = found
    .filter((entry) => entry.state.host_pid === ppid)
    .sort((a, b) => (a.state.updated_at < b.state.updated_at ? 1 : -1));
  return siblings[0] ?? null;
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

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
