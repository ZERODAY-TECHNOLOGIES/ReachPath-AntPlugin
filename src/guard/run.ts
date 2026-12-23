// The guard's decisions. Each hook event is one call of runGuard; the state file carries what must be remembered.
import { statSync } from "node:fs";
import { basename } from "node:path";
import {
  DONE,
  GUARD_VERSION,
  deleteGuardState,
  dropOtherSessions,
  endPermissionMode,
  isRunning,
  listGuardStates,
  listLeftBehind,
  readGuardState,
  readHistory,
  sleep,
  stillLimited,
  updateGuardState,
  updateHistory,
  writePermissionMode,
  type GuardRead,
  type GuardState,
  type GuardStateName,
} from "../guard-state.ts";
import { checkPath } from "../paths.ts";
import { endsTask, isSubagent, parseHook, parseToolCall, parseToolResult, permissionMode, promptId, readsProjects, type HookInput, type ToolCall } from "./input.ts";
import { callResult, compactNote, findOpenQuestion, holdsPrompt, readTranscript } from "./transcript.ts";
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
  historyWaitMs: number;
}

/** Claude Code writes the conversation a moment after it acts on it: 30 to 40 ms when measured. */
const HISTORY_WAIT_MS = 1_500;

const FAILED = "ReachPath's safety check failed. Run /plugin and disable ReachPath to continue without it.";
const QUESTION =
  "ReachPath question in progress: only reading in the shared folders is allowed. Answer with task_finish, or use /reachpath:stop.";
const SEARCH =
  "ReachPath question in progress: this folder is too large to check or holds files that may not be searched. Search a subfolder, or use Glob and Read.";
const CLOSING = "This ReachPath question was handed over. Its limits end with this turn: stop here.";
const UNREADABLE = "ReachPath's guard state cannot be read, so it cannot tell what is allowed. Use /reachpath:stop, or start a new session.";
const ELSEWHERE =
  "This conversation is also open in another window, which still has the last ReachPath question in front of it. Close that window first, or start a new session.";
const unchecked = (source: string | undefined) =>
  "ReachPath cannot read this conversation, so it cannot tell whether a question is open in it. Use /reachpath:stop, or start a new session." +
  // A copy keeps the text, so this helps only the next ones. A second window on that conversation is the last resort.
  (source === undefined
    ? ""
    : ` Another conversation still holds a question. To keep this from coming back, the user can answer it or type /reachpath:stop in the window where it is open. If no window has it open, claude --resume ${source} in a terminal opens it.`);
const accepting = (id: string) =>
  `ReachPath task ${id} is being accepted: only ReachPath tools for tasks and companies are allowed. Accept it again, or use /reachpath:stop to leave.`;
const busy = (id: string) => `This window already has ReachPath task ${id}. Finish or release it first.`;

const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** What Claude Code uses as a session id. Only such an id is put in a command for the user. */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Stands for the prompt of a turn that stopped without naming one. */
const NO_ID = "?";

export function runGuard(
  command: string | undefined,
  input: string,
  env: Record<string, string | undefined>,
  hostPid: number,
  historyWaitMs = HISTORY_WAIT_MS,
): GuardOutcome {
  try {
    const context: Context = { data: env["CLAUDE_PLUGIN_DATA"] ?? "", project: env["CLAUDE_PROJECT_DIR"] || undefined, hostPid, historyWaitMs };
    switch (command) {
      case "start":
        return { code: 0, stdout: start(parseHook(input, "SessionStart"), context), stderr: "" };
      case "prompt":
        rememberMode(parseHook(input, "UserPromptSubmit"), context);
        break;
      case "pre": {
        const call = parseToolCall(input, "PreToolUse");
        const reason = pre(call, context);
        rememberMode(call, context);
        return { code: 0, stdout: reason === null ? "" : deny(reason), stderr: "" };
      }
      case "post":
        post(parseToolCall(input, "PostToolUse"), context);
        break;
      case "post-failure":
        postFailure(parseToolCall(input, "PostToolUseFailure"), context);
        break;
      case "permission": {
        const hook = parseHook(input, "PermissionRequest");
        rememberMode(hook, context);
        setWaiting(hook.session_id, context, true);
        break;
      }
      case "stop": {
        const hook = parseHook(input, "Stop");
        rememberMode(hook, context);
        stop(hook, context);
        break;
      }
      case "end":
        end(parseHook(input, "SessionEnd").session_id, context);
        break;
      default:
        // Not 2, which would also stop a prompt. Before a tool, onFailure in hooks.json blocks on any failure.
        return { code: 1, stdout: "", stderr: FAILED };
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

/** Every event used here carries the mode, so a missing one is not known. A subagent can have a mode of its own. */
function rememberMode({ session_id, raw }: HookInput, context: Context, begins = false): void {
  if (isSubagent(raw)) return;
  try {
    writePermissionMode(context.data, session_id, { permissionMode: permissionMode(raw), hostPid: context.hostPid, begins });
  } catch {
    // Only what the server reports about the window. It must never stop a tool or a prompt.
  }
}

/** Null lets the call go on to Claude Code's own permission rules. */
function pre(call: ToolCall, context: Context): string | null {
  const refusal = checkHistory(call, context);
  if (refusal !== null) return refusal;
  goOn(call, context);
  settleAccept(call, context);
  if (call.own === "task_accept") return preAccept(call, context);
  const read = readGuardState(context.data, call.session_id);
  if (read.status === "none") return null;
  if (read.status === "unreadable") return leadsOut(call) ? null : UNREADABLE;
  const state = seenBy(context.hostPid, read.state);
  if (turnIsOver(call, state)) {
    // A subagent of an earlier prompt may go on, but only the window's own next prompt ends the limits.
    if (!isSubagent(call.raw)) {
      updateGuardState(context.data, call.session_id, (again) => {
        if (again.status !== "ok") return undefined;
        const mine = seenBy(context.hostPid, again.state);
        if (!turnIsOver(call, mine)) return undefined;
        updateHistory(context.data, call.session_id, { checked: true });
        return withoutLimits(mine);
      });
    }
    return null;
  }
  if (state.ended_prompt === NO_ID && call.prompt_id !== "" && !isSubagent(call.raw)) {
    // It may still be the turn that stopped, so the limits last until a prompt after this one.
    updateGuardState(context.data, call.session_id, (again) => {
      if (again.status !== "ok") return undefined;
      const mine = seenBy(context.hostPid, again.state);
      return mine.ended_prompt === NO_ID ? { ...mine, ended_prompt: call.prompt_id } : undefined;
    });
  }
  // A subagent can have a permission mode of its own.
  const permission_mode = isSubagent(call.raw) ? state.permission_mode : call.permission_mode;
  if (state.waiting || state !== read.state || state.permission_mode !== permission_mode) {
    try {
      updateGuardState(context.data, call.session_id, (again) =>
        again.status === "ok"
          ? { ...seenBy(context.hostPid, again.state), waiting: false, permission_mode, updated_at: now() }
          : undefined,
      );
    } catch {
      // What the server reports about the window. The other window stays in the file as it was.
    }
  }
  if (call.own === "task_answers") noteAnswersCall(call, context, "starts");
  return decide(call, state, context.project ?? call.cwd);
}

/** Lets the server show answers only for a call that the guard let through in a window it limits. */
function noteAnswersCall(call: ToolCall, context: Context, event: "starts" | "ends"): void {
  try {
    updateGuardState(context.data, call.session_id, (read) => {
      if (read.status !== "ok" || read.state.task_id !== call.tool_input["task_id"]) return undefined;
      const answer_calls = read.state.answer_calls.filter((id) => id !== callId(call));
      return { ...read.state, answer_calls: event === "starts" ? [...answer_calls, callId(call)] : answer_calls, updated_at: now() };
    });
  } catch {
    // Without the note the answers to a question are not shown.
  }
}

/** Remembers how a session began, and marks a summary with the question that is still open. */
function start(hook: HookInput, context: Context): string {
  const { session_id, raw } = hook;
  const source = raw["source"];
  if (source === "compact") {
    const read = readGuardState(context.data, session_id);
    if (read.status !== "ok" || (read.state.state !== "accepting" && read.state.state !== "question")) return "";
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: compactNote(read.state.task_id) },
    });
  }
  updateGuardState(context.data, session_id, (read) => {
    const isNew = source === "startup" || source === "clear";
    const before = readHistory(context.data, session_id);
    // A fork that was never searched stays one, however often it is resumed.
    const isStillFork = source === "resume" && before.start === "fork" && !before.checked;
    updateHistory(context.data, session_id, {
      start: isStillFork ? "fork" : typeof source === "string" ? source : "",
      checked: isNew,
      risky: !isNew && ((isStillFork && before.risky) || questionHolders(session_id, context).length > 0),
      waited: "",
      ended: false,
    });
    return read.status === "ok" ? openedBy(context.hostPid, read.state) : undefined;
  });
  // SessionStart does not say the mode, so it is unknown until the next event, not what it was before /clear.
  rememberMode(hook, context, true);
  return "";
}

/** What /reachpath:stop needs, also when the guard cannot tell what the window works on. */
function leadsOut(call: ToolCall): boolean {
  return call.own === "tasks_list" || call.own === "task_release";
}

/**
 * A session without a state file can still have a question in front of it: a fork gets a new session id, and Claude
 * Code does not name the parent. So the conversation itself is searched, once, before the first call.
 */
function checkHistory(call: ToolCall, context: Context): string | null {
  if (readGuardState(context.data, call.session_id).status !== "none") return null;
  const history = readHistory(context.data, call.session_id);
  if (history.checked) return null;
  const elsewhere = openElsewhere(call.session_id, context);
  const sources = questionHolders(call.session_id, context);
  const isRisky = history.risky || sources.length > 0;
  const path = call.raw["transcript_path"];
  const source = sources.find((sessionId) => UUID.test(sessionId));
  // A subagent may have a file of its own, which says nothing about the window.
  const isOwnFile = !isSubagent(call.raw) || basename(String(path)) === `${call.session_id}.jsonl`;

  const deadline = Date.now() + (history.waited === call.prompt_id && call.prompt_id !== "" ? 0 : context.historyWaitMs);
  let transcript = readTranscript(path);
  for (;;) {
    const found =
      typeof transcript === "string"
        ? null
        : findOpenQuestion(transcript, elsewhere.map(({ state }) => state.task_id), history.start !== "resume");
    if (found && !history.tasks.includes(found.taskId)) {
      const twin = elsewhere.find(({ state }) => state.task_id === found.taskId);
      const roots = twin?.state.read_roots ?? readRoots(found.answer?.["read_roots"], context.project ?? call.cwd);
      updateGuardState(context.data, call.session_id, (read) =>
        read.status === "none" ? newState("question", found.taskId, roots, call, context) : undefined,
      );
      return null;
    }
    // Claude Code writes in order, so with the current prompt everything before it is there.
    const isWhole =
      typeof transcript !== "string" && transcript.length > 0 && (call.prompt_id === "" || holdsPrompt(transcript, call.prompt_id));
    if (isWhole && isOwnFile) {
      // Without an open question here, a mark of one is left from an accept that never brought its text.
      noteHistory(call, context, { checked: true, ...(found === null ? { left: [] } : {}) });
      return null;
    }
    if ((history.start === "" && !isRisky) || leadsOut(call)) return null;
    const before = size(transcript);
    do {
      if (Date.now() >= deadline) return notWhole(call, context, transcript, { isRisky, source, isOwnFile, holdsNone: found === null });
      sleep(20);
      transcript = readTranscript(path);
    } while (size(transcript) === before);
  }
}

/**
 * The current prompt did not reach the disk. Claude Code writes nothing for a conversation that is not to be saved:
 * a resumed one keeps its old file, which is whole and was just searched. A fork gets no file, or one that is not
 * whole, so it can go on only if no conversation on this computer held a question when it began, or holds one now.
 */
function notWhole(
  call: ToolCall,
  context: Context,
  transcript: Buffer | string,
  { isRisky, source, isOwnFile, holdsNone }: { isRisky: boolean; source: string | undefined; isOwnFile: boolean; holdsNone: boolean },
): string | null {
  const { start } = readHistory(context.data, call.session_id);
  const isSearched = typeof transcript !== "string" && isOwnFile;
  if (isSearched ? isRisky && start !== "resume" : isRisky || transcript !== "missing" || start !== "fork") {
    noteHistory(call, context, { waited: call.prompt_id });
    return unchecked(source);
  }
  const isKnown = isSearched && start === "resume" && holdsNone;
  noteHistory(call, context, isOwnFile ? { checked: true, ...(isKnown ? { left: [] } : {}) } : { waited: call.prompt_id });
  return null;
}

/** Only saves work: without it the next call looks again. */
function noteHistory(call: ToolCall, context: Context, change: { checked: true; left?: string[] } | { waited: string }): void {
  try {
    updateGuardState(context.data, call.session_id, () => {
      updateHistory(context.data, call.session_id, change);
      return undefined;
    });
  } catch {
    // It must not stop a tool in an ordinary window.
  }
}

const size = (transcript: Buffer | string) => (typeof transcript === "string" ? -1 : transcript.length);

function mayCarryQuestion(call: ToolCall, context: Context): boolean {
  const { checked, start } = readHistory(context.data, call.session_id);
  return !checked && (start !== "" || openElsewhere(call.session_id, context).length > 0);
}

function openElsewhere(ownSession: string, context: Context) {
  return listGuardStates(context.data).filter(
    ({ sessionId, state }) => sessionId !== ownSession && state.state !== "task" && state.ended_prompt === "",
  );
}

/** The other sessions whose conversation holds a question that was not handed over there. A copy may hold it too. */
function questionHolders(ownSession: string, context: Context): string[] {
  const left = listLeftBehind(context.data).filter((sessionId) => sessionId !== ownSession);
  return [...openElsewhere(ownSession, context).map(({ sessionId }) => sessionId), ...left];
}

/** After /clear the text is gone, but a window that goes on with the question can get it back, and its limits with it. */
function goOn(call: ToolCall, context: Context): void {
  if (call.own === null || call.own === "task_accept" || call.own === "task_release") return;
  const id = call.tool_input["task_id"];
  if (typeof id !== "string" || readGuardState(context.data, call.session_id).status !== "none") return;
  const before = openElsewhere(call.session_id, context).find(({ state }) => state.task_id === id && state.host_pid === context.hostPid);
  if (!before) return;
  updateGuardState(context.data, call.session_id, (read) =>
    read.status === "none" ? newState("question", id, before.state.read_roots, call, context) : undefined,
  );
}

/**
 * Leaves `accepting` when no hook reported how the call ended: Claude Code runs none after a declined permission
 * prompt or an interrupt. Its recorded result decides. Without one the call may still be running, and nothing changes.
 */
function settleAccept(call: ToolCall, context: Context): void {
  const before = readGuardState(context.data, call.session_id);
  if (before.status !== "ok" || before.state.state !== "accepting" || before.state.accept_calls.length === 0) return;
  const transcript = readTranscript(call.raw["transcript_path"]);
  if (typeof transcript === "string") return;
  updateGuardState(context.data, call.session_id, (read) => {
    if (read.status !== "ok" || read.state.state !== "accepting") return undefined;
    const results = read.state.accept_calls.map((id) => ({ id, result: callResult(transcript, id) }));
    const waiting = results.filter(({ result }) => result.status === "pending").map(({ id }) => id);
    for (const { result } of results) {
      if (result.status === "ok") return acceptedState(read.state.task_id, result.answer, call, context, waiting, read);
    }
    return results.length > 0 && waiting.length === 0 ? null : undefined;
  });
}

function preAccept(call: ToolCall, context: Context): string | null {
  const id = call.tool_input["task_id"];
  if (typeof id !== "string" || !TASK_ID.test(id)) return "This is not a ReachPath task id. Use one from tasks_list.";
  let refusal: string | null = null;
  updateGuardState(context.data, call.session_id, (read) => {
    if (read.status === "unreadable") {
      refusal = UNREADABLE;
      return undefined;
    }
    const fresh = () => ({ ...newState("accepting", id, [], call, context), accept_calls: [callId(call)] });
    if (read.status === "none") return fresh();
    const state = seenBy(context.hostPid, read.state);
    if (turnIsOver(call, state)) {
      if (withoutLimits(state) === null) return fresh();
      refusal = ELSEWHERE;
    } else if (state.state === "closing") refusal = CLOSING;
    else if (state.task_id !== id) refusal = state.state === "accepting" ? accepting(state.task_id) : busy(state.task_id);
    // The same task again changes nothing: a failed call must not free a window that already has the text.
    else return { ...state, permission_mode: call.permission_mode, updated_at: now(), accept_calls: [...others(state, call), callId(call)] };
    return undefined;
  });
  return refusal;
}

/** "" stands for a call without an id, which can never be settled from the conversation. */
function callId(call: ToolCall): string {
  const id = call.raw["tool_use_id"];
  return typeof id === "string" ? id : "";
}

/** The other task_accept calls that still wait for their answer. */
function others(state: GuardState, call: ToolCall): string[] {
  return state.accept_calls.filter((id) => id !== callId(call));
}

function decide(call: ToolCall, state: GuardState, project: string): string | null {
  switch (state.state) {
    case "task":
      return null;
    case "accepting":
      // Whose task it is, and so what may be read for it, is known only after the answer.
      return call.own !== null && !readsProjects(call) && filesAllowed(call, [], project) ? null : accepting(state.task_id);
    case "question":
      return checkQuestion(call, state.read_roots, project);
    case "closing":
      // ReachPath no longer counts the person who asked, so it would answer with the owner's rights.
      return !readsProjects(call) && checkQuestion(call, state.read_roots, project) === null ? null : CLOSING;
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
  if (call.own === "task_answers") return noteAnswersCall(call, context, "ends");
  const result = parseToolResult(call.raw["tool_response"]);
  if (result?.["ok"] === false) return failed(call, context, result["code"]);
  if (call.own === "task_accept") accepted(call, context, result);
  else if (call.own === "task_finish" || call.own === "task_release") handedOver(call, context);
}

function postFailure(call: ToolCall, context: Context): void {
  if (call.own === "task_answers") return noteAnswersCall(call, context, "ends");
  failed(call, context, parseToolResult(call.raw["error"])?.["code"]);
}

function accepted(call: ToolCall, context: Context, result: Record<string, unknown> | null): void {
  const id = String(call.tool_input["task_id"]);
  updateGuardState(context.data, call.session_id, (read) => {
    if (read.status === "unreadable") return undefined;
    const waiting = read.status === "ok" && read.state.task_id === id ? others(read.state, call) : [];
    if (result?.["kind"] === "task") {
      const free = read.status === "none" || (read.state.task_id === id && (read.state.state === "accepting" || read.state.state === "task"));
      return free ? acceptedState(id, result, call, context, waiting, read) : undefined;
    }
    return acceptedState(id, result, call, context, waiting, read);
  });
}

/** Anything that is not clearly a task is guarded as a question. */
function acceptedState(
  id: string, result: Record<string, unknown> | null, call: ToolCall, context: Context, waiting: string[], before: GuardRead,
): GuardState {
  const isTask = result?.["kind"] === "task";
  const roots = isTask ? [] : readRoots(result?.["read_roots"], context.project ?? call.cwd);
  // A question limits every window that has this conversation open.
  const others = before.status === "ok" ? seenBy(context.hostPid, before.state).others : {};
  return { ...newState(isTask ? "task" : "question", id, roots, call, context), accept_calls: waiting, others };
}

function failed(call: ToolCall, context: Context, code: unknown): void {
  if (call.own === "task_accept") {
    updateGuardState(context.data, call.session_id, (read) => {
      if (read.status !== "ok" || read.state.task_id !== call.tool_input["task_id"]) return undefined;
      const accept_calls = others(read.state, call);
      return read.state.state === "accepting" && accept_calls.length === 0 ? null : { ...read.state, accept_calls, updated_at: now() };
    });
  } else if (endsTask(call.own, code)) {
    handedOver(call, context);
  }
}

/** The limits still last until the turn ends. */
function handedOver(call: ToolCall, context: Context): void {
  const id = String(call.tool_input["task_id"]);
  const close = () => newState("closing", id, [], call, context);
  updateGuardState(context.data, call.session_id, (read) => {
    const { tasks, left } = readHistory(context.data, call.session_id);
    // A window that cannot tell what it holds gives everything back.
    const stays = read.status === "ok" ? left.filter((other) => other !== id) : call.own === "task_release" ? [] : left;
    if (stays.length < left.length) updateHistory(context.data, call.session_id, { left: stays });
    // The way out for a person whose window cannot be checked.
    if (read.status === "none") return call.own === "task_release" && mayCarryQuestion(call, context) ? close() : undefined;
    if (read.status === "unreadable") return call.own === "task_release" ? close() : undefined;
    if (read.state.task_id !== id) return undefined;
    if (read.state.state === "task") return null;
    if (!tasks.includes(id)) updateHistory(context.data, call.session_id, { tasks: [...tasks, id] });
    return { ...seenBy(context.hostPid, read.state), state: "closing", waiting: false, updated_at: now() };
  });
  dropOtherSessions(context.data, { taskId: id, keepSession: call.session_id, hostPid: context.hostPid });
}

/** The conversation can be resumed later, so whatever still limits it stays. */
function end(sessionId: string, context: Context): void {
  endPermissionMode(context.data, sessionId);
  const read = readGuardState(context.data, sessionId);
  if (read.status !== "ok") return;
  if (read.state.state === "task") return deleteGuardState(context.data, sessionId);
  // Claude Code gives this event little time.
  updateGuardState(context.data, sessionId, (again) => (again.status === "ok" ? closedBy(context.hostPid, again.state) : undefined), { waitMs: 500 });
}

function stop({ session_id, raw }: HookInput, context: Context): void {
  // The turn that must end is the window's own, not that of a subagent or teammate.
  if (isSubagent(raw)) return;
  if (readGuardState(context.data, session_id).status !== "ok") return;
  updateGuardState(context.data, session_id, (read) => {
    if (read.status !== "ok") return undefined;
    if (read.state.state === "closing") {
      // Another Stop hook can still send the model back to work under the same prompt.
      const ended_prompt = promptId(raw) || NO_ID;
      // Without any ids, a second stop that no Stop hook caused is the end of a later turn.
      const mine = seenBy(context.hostPid, read.state);
      const isLater = ended_prompt === NO_ID && mine.ended_prompt === NO_ID && raw["stop_hook_active"] === false;
      // The end of a later turn, which the question did not limit.
      if (turnIsOver({ prompt_id: promptId(raw) }, mine)) {
        updateHistory(context.data, session_id, { checked: true });
        return withoutLimits(mine);
      }
      return isLater ? withoutLimits(mine) : { ...mine, ended_prompt, waiting: false, updated_at: now() };
    }
    return read.state.waiting ? { ...read.state, waiting: false, updated_at: now() } : undefined;
  });
}

/** The state as this process sees it: `ended_prompt` is its own, and the process that wrote last joins the others. */
function seenBy(pid: number, state: GuardState): GuardState {
  if (state.host_pid === pid) return state.host_left ? { ...state, host_left: false } : state;
  // With no other window left, this is the same one in a new process.
  const isAlone = !(pid in state.others) && ![state.host_pid, ...Object.keys(state.others).map(Number)].some(isRunning);
  if (isAlone) return { ...state, host_pid: pid, host_left: false, others: {} };
  const { [pid]: ended_prompt = "", ...others } = state.others;
  if (!state.host_left && state.host_pid > 0) others[state.host_pid] = state.ended_prompt;
  return { ...state, host_pid: pid, host_left: false, ended_prompt, others };
}

/** What stays when this process is free of the question: null, unless another window is still in the turn that held it. */
function withoutLimits(state: GuardState): GuardState | null {
  const others = stillLimited(state.others);
  return Object.keys(others).length === 0 ? null : { ...state, ended_prompt: DONE, others, updated_at: now() };
}

/** A question limits a second window from its start, whether or not it makes a call before the first hands it over. */
function openedBy(pid: number, state: GuardState): GuardState | undefined {
  if (state.state !== "accepting" && state.state !== "question") return undefined;
  if (pid === state.host_pid) return state.host_left ? { ...state, host_left: false } : undefined;
  return { ...state, others: { ...state.others, [pid]: "" } };
}

function closedBy(pid: number, state: GuardState): GuardState | null | undefined {
  if (pid !== state.host_pid && !(pid in state.others)) return undefined;
  if (state.state === "closing") {
    const mine = seenBy(pid, state);
    const next = mine.ended_prompt === "" ? mine : withoutLimits(mine);
    return next && { ...next, host_left: true };
  }
  if (pid === state.host_pid) return { ...state, host_left: true };
  const { [pid]: _closed, ...others } = state.others;
  return { ...state, others };
}

function turnIsOver(call: Pick<ToolCall, "prompt_id">, state: GuardState): boolean {
  if (state.state === "closing" && state.ended_prompt === DONE) return true;
  return state.state === "closing" && !["", NO_ID].includes(state.ended_prompt) && call.prompt_id !== "" && call.prompt_id !== state.ended_prompt;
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
    host_left: false,
    others: {},
    accept_calls: [],
    answer_calls: [],
  };
}

function now(): string {
  return new Date().toISOString();
}
