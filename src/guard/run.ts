// The guard's decisions. Each hook event is one call of runGuard; the state file carries what must be remembered.
import { statSync } from "node:fs";
import {
  GUARD_VERSION,
  addSeen,
  deleteGuardState,
  listGuardStates,
  readGuardState,
  readSeen,
  updateGuardState,
  type GuardState,
  type GuardStateName,
} from "../guard-state.ts";
import { checkPath } from "../paths.ts";
import { parseHook, parseToolCall, parseToolResult, permissionMode, promptId, type ToolCall } from "./input.ts";
import { callResult, carriesTask, holdsPrompt, readTranscript } from "./transcript.ts";
import { isSafePattern, mayHoldSecrets } from "./search.ts";

export interface GuardOutcome {
  code: 0 | 1 | 2;
  stdout: string;
  stderr: string;
}

interface Context {
  data: string;
  project: string | undefined;
  hostPid: number;
}

const FAILED = "ReachPath's safety check failed. Run /plugin and disable ReachPath to continue without it.";
const QUESTION =
  "ReachPath question in progress: only reading in the shared folders is allowed. Answer with task_finish, or use /reachpath:stop.";
const SEARCH =
  "ReachPath question in progress: this folder is too large to check or holds files that may not be searched. Search a subfolder, or use Glob and Read.";
const CLOSING = "This ReachPath question was handed over. Its limits end with this turn: stop here.";
const UNREADABLE = "ReachPath's guard state cannot be read, so only task_release is allowed. Use /reachpath:stop, or start a new session.";
const accepting = (id: string) =>
  `ReachPath task ${id} is being accepted: only ReachPath tools are allowed. Accept it again, or use /reachpath:stop to leave.`;
const busy = (id: string) => `This window already has ReachPath task ${id}. Finish or release it first.`;

const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Answers after which the server no longer counts the task as this window's. */
const GONE = new Set([
  "task_closed", "task_expired", "task_taken", "not_found", "access_revoked", "key_invalid", "session_not_connected", "client_too_old",
]);

export function runGuard(
  command: string | undefined,
  input: string,
  env: Record<string, string | undefined>,
  hostPid: number,
): GuardOutcome {
  try {
    const context: Context = { data: env["CLAUDE_PLUGIN_DATA"] ?? "", project: env["CLAUDE_PROJECT_DIR"] || undefined, hostPid };
    switch (command) {
      case "pre": {
        const reason = pre(parseToolCall(input, "PreToolUse"), context);
        return { code: 0, stdout: reason === null ? "" : deny(reason), stderr: "" };
      }
      case "post":
        post(parseToolCall(input, "PostToolUse"), context);
        break;
      case "post-failure":
        postFailure(parseToolCall(input, "PostToolUseFailure"), context);
        break;
      case "permission":
        setWaiting(parseHook(input, "PermissionRequest").session_id, context, true);
        break;
      case "stop":
        stop(input, context);
        break;
      case "end":
        end(parseHook(input, "SessionEnd").session_id, context);
        break;
      default:
        return { code: 2, stdout: "", stderr: FAILED };
    }
    return { code: 0, stdout: "", stderr: "" };
  } catch {
    return command === "pre"
      ? { code: 2, stdout: "", stderr: FAILED }
      : { code: 1, stdout: "", stderr: `ReachPath guard: ${command} failed.` };
  }
}

function deny(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  });
}

/** Null lets the call go on to Claude Code's own permission rules. */
function pre(call: ToolCall, context: Context): string | null {
  inherit(call, context);
  settleAccept(call, context);
  if (call.own === "task_accept") return preAccept(call, context);
  const read = readGuardState(context.data, call.session_id);
  if (read.status === "none") return null;
  if (read.status === "unreadable") return call.own === "task_release" ? null : UNREADABLE;
  if (turnIsOver(call, read.state)) {
    // A subagent of an earlier prompt may go on, but only the window's own next prompt ends the limits.
    if (!isSubagent(call.raw)) {
      updateGuardState(context.data, call.session_id, (again) =>
        again.status === "ok" && turnIsOver(call, again.state) ? null : undefined,
      );
    }
    return null;
  }
  if (read.state.waiting || read.state.host_pid !== context.hostPid) {
    try {
      updateGuardState(context.data, call.session_id, (again) =>
        again.status === "ok" ? { ...again.state, waiting: false, host_pid: context.hostPid, updated_at: now() } : undefined,
      );
    } catch {
      // Only what the server reports about the window; the decision does not depend on it.
    }
  }
  return decide(call, read.state, context.project ?? call.cwd);
}

/**
 * A forked conversation has a new session id and no file, but may carry the text of a question that another file
 * still limits. Claude Code does not name the parent, so the conversation itself is searched, once per question.
 */
function inherit(call: ToolCall, context: Context): void {
  if (readGuardState(context.data, call.session_id).status !== "none") return;
  const others = listGuardStates(context.data).filter(
    ({ sessionId, state }) => sessionId !== call.session_id && state.state !== "task" && state.ended_prompt === "",
  );
  if (others.length === 0) return;
  const seen = readSeen(context.data, call.session_id);
  const open = others.filter(({ state }) => !seen.includes(state.task_id));
  if (open.length === 0) return;
  const transcript = readTranscript(call.raw["transcript_path"]);
  if (transcript === null) return;

  const carried = open.find(({ state }) => carriesTask(transcript, state.task_id));
  if (carried) {
    updateGuardState(context.data, call.session_id, (read) =>
      read.status === "none" ? { ...carried.state, waiting: false, host_pid: context.hostPid, updated_at: now() } : undefined,
    );
    addSeen(context.data, call.session_id, [carried.state.task_id]);
  } else if (holdsPrompt(transcript, call.prompt_id)) {
    // Claude Code writes in order, so everything before the current prompt has been searched.
    addSeen(context.data, call.session_id, open.map(({ state }) => state.task_id));
  }
}

/**
 * Leaves `accepting` when no hook reported how the call ended: Claude Code runs none after a declined permission
 * prompt or an interrupt. Its recorded result decides. Without one the call may still be running, and nothing changes.
 */
function settleAccept(call: ToolCall, context: Context): void {
  const before = readGuardState(context.data, call.session_id);
  if (before.status !== "ok" || before.state.state !== "accepting" || before.state.accept_calls.length === 0) return;
  const transcript = readTranscript(call.raw["transcript_path"]);
  if (transcript === null) return;
  updateGuardState(context.data, call.session_id, (read) => {
    if (read.status !== "ok" || read.state.state !== "accepting") return undefined;
    const results = read.state.accept_calls.map((id) => callResult(transcript, id));
    const arrived = results.find((result) => result.status === "ok");
    if (arrived?.status === "ok") return acceptedState(read.state.task_id, arrived.answer, call, context);
    return results.length > 0 && results.every((result) => result.status === "error") ? null : undefined;
  });
}

function preAccept(call: ToolCall, context: Context): string | null {
  const id = call.tool_input["task_id"];
  if (typeof id !== "string" || !TASK_ID.test(id)) return "This is not a ReachPath task id. Use one from tasks_list.";
  const callId = call.raw["tool_use_id"];
  // A call without an id can never be settled from the conversation; "" stands for it.
  const calls = [typeof callId === "string" ? callId : ""];
  let refusal: string | null = null;
  updateGuardState(context.data, call.session_id, (read) => {
    if (read.status === "unreadable") {
      refusal = UNREADABLE;
      return undefined;
    }
    if (read.status === "none" || turnIsOver(call, read.state)) {
      return { ...newState("accepting", id, [], call, context), accept_calls: calls };
    }
    if (read.state.state === "closing") refusal = CLOSING;
    else if (read.state.task_id !== id) refusal = read.state.state === "accepting" ? accepting(read.state.task_id) : busy(read.state.task_id);
    // The same task again changes nothing: a failed call must not free a window that already has the text.
    else {
      return {
        ...read.state,
        permission_mode: call.permission_mode,
        host_pid: context.hostPid,
        updated_at: now(),
        accept_calls: [...read.state.accept_calls, ...calls],
      };
    }
    return undefined;
  });
  if (refusal === null) addSeen(context.data, call.session_id, [id]);
  return refusal;
}

function decide(call: ToolCall, state: GuardState, project: string): string | null {
  switch (state.state) {
    case "task":
      return null;
    case "accepting":
      return call.own !== null && filesAllowed(call, [], project) ? null : accepting(state.task_id);
    case "question":
      return checkQuestion(call, state.read_roots, project);
    case "closing":
      return checkQuestion(call, state.read_roots, project) === null ? null : CLOSING;
  }
}

function checkQuestion(call: ToolCall, roots: string[], project: string): string | null {
  if (call.own !== null) return filesAllowed(call, roots, project) ? null : QUESTION;
  const input = call.tool_input;
  const within = (path: unknown) => checkPath(path, { cwd: call.cwd, roots });
  switch (call.tool_name) {
    case "ToolSearch":
      return null;
    case "Read":
      return within(input["file_path"]).ok ? null : QUESTION;
    case "Glob":
      return within(input["path"] === undefined ? call.cwd : input["path"]).ok && isSafePattern(input["pattern"]) ? null : QUESTION;
    case "Grep": {
      const mode = input["output_mode"];
      if (mode !== undefined && mode !== "files_with_matches" && mode !== "count") return QUESTION;
      if (input["glob"] !== undefined && !isSafePattern(input["glob"])) return QUESTION;
      const target = within(input["path"] === undefined ? call.cwd : input["path"]);
      if (!target.ok) return QUESTION;
      return statSync(target.realPath).isDirectory() && mayHoldSecrets(target.realPath) ? SEARCH : null;
    }
    default:
      return QUESTION;
  }
}

/** A question may hand over only what it may read. The server checks the same files again when it opens them. */
function filesAllowed(call: ToolCall, roots: string[], project: string): boolean {
  const files = call.tool_input["files"];
  if (call.own !== "task_finish" || files === undefined) return true;
  return Array.isArray(files) && files.every((file) => checkPath(file, { cwd: project, roots }).ok);
}

function post(call: ToolCall, context: Context): void {
  const result = parseToolResult(call.raw["tool_response"]);
  if (result?.["ok"] === false) return failed(call, context, result["code"]);
  if (call.own === "task_accept") accepted(call, context, result);
  else if (call.own === "task_finish" || call.own === "task_release") handedOver(call, context);
}

function postFailure(call: ToolCall, context: Context): void {
  failed(call, context, parseToolResult(call.raw["error"])?.["code"]);
}

function accepted(call: ToolCall, context: Context, result: Record<string, unknown> | null): void {
  const id = String(call.tool_input["task_id"]);
  updateGuardState(context.data, call.session_id, (read) => {
    if (read.status === "unreadable") return undefined;
    if (result?.["kind"] === "task") {
      const free = read.status === "none" || (read.state.task_id === id && (read.state.state === "accepting" || read.state.state === "task"));
      return free ? acceptedState(id, result, call, context) : undefined;
    }
    return acceptedState(id, result, call, context);
  });
}

/** Anything that is not clearly a task is guarded as a question. */
function acceptedState(id: string, result: Record<string, unknown> | null, call: ToolCall, context: Context): GuardState {
  if (result?.["kind"] === "task") return newState("task", id, [], call, context);
  return newState("question", id, readRoots(result?.["read_roots"], context.project ?? call.cwd), call, context);
}

function failed(call: ToolCall, context: Context, code: unknown): void {
  if (call.own === "task_accept") {
    updateGuardState(context.data, call.session_id, (read) =>
      read.status === "ok" && read.state.state === "accepting" && read.state.task_id === call.tool_input["task_id"] ? null : undefined,
    );
  } else if (call.own === "task_release" || (call.own === "task_finish" && typeof code === "string" && GONE.has(code))) {
    // Taking the window back must work even when ReachPath does not answer. The limits still last until the turn ends.
    handedOver(call, context);
  }
}

function handedOver(call: ToolCall, context: Context): void {
  const id = call.tool_input["task_id"];
  updateGuardState(context.data, call.session_id, (read) => {
    if (read.status === "none") return undefined;
    if (read.status === "unreadable") return call.own === "task_release" ? newState("closing", String(id), [], call, context) : undefined;
    if (read.state.task_id !== id) return undefined;
    return read.state.state === "task" ? null : { ...read.state, state: "closing", waiting: false, updated_at: now() };
  });
}

/** The conversation can be resumed later, so whatever still limits it stays. */
function end(sessionId: string, context: Context): void {
  const read = readGuardState(context.data, sessionId);
  if (read.status !== "ok") return;
  // No lock: Claude Code gives this event little time, and the session is over.
  if (read.state.state === "task" || read.state.ended_prompt !== "") deleteGuardState(context.data, sessionId);
}

function stop(input: string, context: Context): void {
  const { session_id, raw } = parseHook(input, "Stop");
  // The turn that must end is the window's own, not that of a subagent or teammate.
  if (isSubagent(raw)) return;
  if (readGuardState(context.data, session_id).status !== "ok") return;
  updateGuardState(context.data, session_id, (read) => {
    if (read.status !== "ok") return undefined;
    if (read.state.state === "closing") {
      // Another Stop hook can still send the model back to work under the same prompt.
      const ended_prompt = promptId(raw);
      return ended_prompt === "" ? null : { ...read.state, ended_prompt, waiting: false, updated_at: now() };
    }
    return read.state.waiting ? { ...read.state, waiting: false, updated_at: now() } : undefined;
  });
}

function turnIsOver(call: ToolCall, state: GuardState): boolean {
  return state.state === "closing" && state.ended_prompt !== "" && call.prompt_id !== "" && call.prompt_id !== state.ended_prompt;
}

function isSubagent(raw: Record<string, unknown>): boolean {
  return typeof raw["agent_id"] === "string" && raw["agent_id"] !== "";
}

function setWaiting(sessionId: string, context: Context, waiting: boolean): void {
  if (readGuardState(context.data, sessionId).status !== "ok") return;
  updateGuardState(context.data, sessionId, (read) =>
    read.status === "ok" && read.state.waiting !== waiting ? { ...read.state, waiting, updated_at: now() } : undefined,
  );
}

function readRoots(value: unknown, project: string): string[] {
  if (!Array.isArray(value)) return [];
  const found = value.map((root) => checkPath(root, { cwd: project, roots: [project] }));
  return found.flatMap((result) => (result.ok ? [result.realPath] : []));
}

function newState(state: GuardStateName, id: string, roots: string[], call: ToolCall, context: Context): GuardState {
  return {
    v: GUARD_VERSION,
    state,
    task_id: id,
    read_roots: roots,
    permission_mode: permissionMode(call.raw),
    updated_at: now(),
    waiting: false,
    host_pid: context.hostPid,
    ended_prompt: "",
    accept_calls: [],
  };
}

function now(): string {
  return new Date().toISOString();
}
