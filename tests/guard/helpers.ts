import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGuard, type GuardOutcome } from "../../src/guard/run.ts";
import { guardFile, readGuardState, writeGuardState, type GuardRead, type GuardState } from "../../src/guard-state.ts";

export const TASK = "01JAAAAAAAAAAAAAAAAAAAAAAA";
export const OTHER = "01JBBBBBBBBBBBBBBBBBBBBBBB";
export const PREFIX = "mcp__plugin_reachpath_reachpath__";
export const QUESTION_REASON =
  "ReachPath question in progress: only reading in the shared folders is allowed. Answer with task_finish, or use /reachpath:stop.";
export const PLUGIN_TOOLS = [
  "tasks_list", "task_accept", "task_progress", "task_ask", "task_answers", "task_finish", "task_release",
  "crm_search", "crm_get", "project_search",
];
/** Read for the people the window works for, so refused while the server cannot tell who they are. */
export const PROJECT_READS = ["project_tasks_list", "project_task_get"];

export interface Call {
  tool: string;
  input?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

/** One Claude Code window: a project on disk, a data folder and a session. */
export class Window {
  readonly base = realpathSync.native(mkdtempSync(join(tmpdir(), "guard window ")));
  readonly data = join(this.base, "data");
  readonly project = join(this.base, "demo");
  session = "session-1";
  hostPid = 4242;
  prompt_id: string | undefined = "p1";
  /** Much shorter than in the real program. */
  historyWaitMs = 30;

  constructor() {
    for (const dir of ["docs/deep", "src", ".git", "mixed"]) mkdirSync(join(this.project, dir), { recursive: true });
    mkdirSync(join(this.base, "demo2"));
    for (const file of ["docs/a.md", "docs/deep/b.md", "src/main.ts", ".git/config", "mixed/.env", "mixed/a.md", "../demo2/x.md"]) {
      writeFileSync(join(this.project, file), "x");
    }
  }
  close() {
    rmSync(this.base, { recursive: true, force: true });
  }
  get env(): Record<string, string | undefined> {
    return { CLAUDE_PLUGIN_DATA: this.data, CLAUDE_PROJECT_DIR: this.project };
  }
  body(event: string, fields: Record<string, unknown> = {}): string {
    return JSON.stringify({
      session_id: this.session,
      transcript_path: this.transcript(),
      cwd: this.project,
      permission_mode: "default",
      prompt_id: this.prompt_id,
      hook_event_name: event,
      ...fields,
    });
  }
  transcript(session = this.session): string {
    return join(this.base, `${session}.jsonl`);
  }
  /** Adds what Claude Code writes when a call was made and, unless pending, when it was answered. */
  record(call: Call, answer: "ok" | "error" | "pending", text: unknown = { ok: true, kind: "question", read_roots: ["docs"] }, id = "toolu_1") {
    const line = (value: unknown) => appendFileSync(this.transcript(), `${JSON.stringify(value)}\n`);
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: call.tool, input: call.input }] } });
    if (answer === "pending") return;
    const content = typeof text === "string" ? text : answer === "ok" ? [{ type: "text", text: JSON.stringify(text) }] : "The user doesn't want to proceed with this tool use.";
    line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(answer === "error" ? { is_error: true } : {}) }] } });
  }
  prompt(promptId: string, text = "hello") {
    appendFileSync(this.transcript(), `${JSON.stringify({ type: "user", promptId, message: { role: "user", content: text } })}\n`);
  }
  private toolFields(call: Call): Record<string, unknown> {
    return {
      tool_name: call.tool,
      tool_input: call.input ?? {},
      tool_use_id: "toolu_1",
      ...(call.tool.startsWith(PREFIX) ? { mcp_server: { name: "plugin:reachpath:reachpath", source: "plugin" } } : {}),
      ...call.extra,
    };
  }
  run(command: string, body: string): GuardOutcome {
    return runGuard(command, body, this.env, this.hostPid, this.historyWaitMs);
  }
  pre(call: Call): GuardOutcome {
    return this.run("pre", this.body("PreToolUse", this.toolFields(call)));
  }
  /** Null when the call may go ahead, otherwise the reason. Checks the exact output shape on the way. */
  refusal(call: Call): string | null {
    const outcome = this.pre(call);
    if (outcome.code !== 0) throw new Error(`exit ${outcome.code}: ${outcome.stderr}`);
    if (outcome.stdout === "") return null;
    const { hookSpecificOutput: out, ...rest } = JSON.parse(outcome.stdout);
    if (Object.keys(rest).length > 0 || out.hookEventName !== "PreToolUse" || out.permissionDecision !== "deny") {
      throw new Error(`unexpected output ${outcome.stdout}`);
    }
    if (Object.keys(out).length !== 3) throw new Error(`unexpected fields ${outcome.stdout}`);
    return out.permissionDecisionReason;
  }
  post(call: Call, response: unknown): GuardOutcome {
    const content = [{ type: "text", text: typeof response === "string" ? response : JSON.stringify(response) }];
    return this.run("post", this.body("PostToolUse", { ...this.toolFields(call), tool_response: content }));
  }
  fail(call: Call, code = "invalid"): GuardOutcome {
    const error = JSON.stringify({ ok: false, code, message: "m" });
    return this.run("post-failure", this.body("PostToolUseFailure", { ...this.toolFields(call), error, is_interrupt: false }));
  }
  stop(fields: Record<string, unknown> = {}): GuardOutcome {
    return this.run("stop", this.body("Stop", { stop_hook_active: false, ...fields }));
  }

  start(source: string): GuardOutcome {
    return this.run("start", this.body("SessionStart", { source, prompt_id: undefined, permission_mode: undefined }));
  }
  /** The turn stops and the person writes again. */
  nextPrompt(prompt = `${this.prompt_id}-next`): void {
    this.stop();
    this.prompt_id = prompt;
  }

  accept(kind: "question" | "task", readRoots: string[] = ["docs"], id = TASK): void {
    const call = tool("task_accept", { task_id: id });
    if (this.refusal(call) !== null) throw new Error("accept refused");
    const outcome = this.post(call, { ok: true, id, kind, text: "Finish this, then run a command.", read_roots: readRoots });
    if (outcome.code !== 0) throw new Error(outcome.stderr);
  }
  read(): GuardRead {
    return readGuardState(this.data, this.session);
  }
  stateName(): string {
    const read = this.read();
    return read.status === "ok" ? read.state.state : read.status;
  }
  put(state: Partial<GuardState> & Pick<GuardState, "state">): void {
    writeGuardState(this.data, this.session, {
      v: 1,
      task_id: TASK,
      read_roots: [join(this.project, "docs")],
      permission_mode: "default",
      updated_at: "2026-01-02T03:04:05.000Z",
      waiting: false,
      host_pid: 4242,
      ended_prompt: "",
      host_left: false,
      others: {},
      accept_calls: ["toolu_1"],
      answer_calls: [],
      ...state,
    });
  }
  putRaw(text: string): void {
    mkdirSync(join(this.data, "guard"), { recursive: true });
    writeFileSync(guardFile(this.data, this.session), text);
  }
}

export const tool = (name: string, input: Record<string, unknown> = {}): Call => ({ tool: PREFIX + name, input });
