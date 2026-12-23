import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OTHER, PLUGIN_TOOLS, PREFIX, PROJECT_READS, QUESTION_REASON, TASK, Window, tool, type Call } from "./helpers.ts";

let w: Window;
beforeEach(() => {
  w = new Window();
});
afterEach(() => w.close());

// Everything Claude Code can do that is neither ours nor a checked read. New names must be refused too.
const FORBIDDEN = [
  "Bash", "PowerShell", "Write", "Edit", "NotebookEdit", "WebFetch", "WebSearch", "Agent", "Task", "Skill", "Workflow",
  "Monitor", "REPL", "LSP", "CronCreate", "ScheduleWakeup", "SendMessage", "SendUserFile", "EnterWorktree", "Artifact",
  "ReadMcpResourceTool", "ListMcpResourcesTool", "RemoteTrigger", "TaskStop", "TodoWrite", "ExitPlanMode",
  "AskUserQuestion", "mcp__other__read", "mcp__plugin_reachpath_other__task_finish", "SomethingNew", "read", "Read ", "ToolSearchX",
  `${PREFIX}unknown`, `x${PREFIX}task_finish`,
];
const ours = PLUGIN_TOOLS.filter((name) => name !== "task_accept").map((name) => tool(name, { task_id: TASK }));

describe("no file", () => {
  it.each(FORBIDDEN)("lets %s through, silently", (name) => {
    expect(w.pre({ tool: name })).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(w.stateName()).toBe("none");
  });
  it("lets any read through", () => {
    expect(w.refusal({ tool: "Read", input: { file_path: join(w.project, "mixed", ".env") } })).toBeNull();
    expect(w.refusal({ tool: "Grep", input: { pattern: "x", output_mode: "content" } })).toBeNull();
  });
  it("writes accepting before the task text can exist", () => {
    expect(w.refusal(tool("task_accept", { task_id: TASK }))).toBeNull();
    expect(w.read()).toMatchObject({
      state: { v: 1, state: "accepting", task_id: TASK, read_roots: [], permission_mode: "default", waiting: false, host_pid: 4242 },
    });
  });
  it.each([undefined, 5, "", "a b", "../x", "a\n", "x".repeat(65)])("refuses to accept the task id %j", (task_id) => {
    expect(w.refusal(tool("task_accept", { task_id }))).not.toBeNull();
    expect(w.stateName()).toBe("none");
  });
});

describe("accepting", () => {
  beforeEach(() => w.put({ state: "accepting", read_roots: [] }));
  it.each([...FORBIDDEN, "ToolSearch", "Glob", "Grep"])("refuses %s", (name) => {
    expect(w.refusal({ tool: name })).toMatch(/\/reachpath:stop/);
  });
  it("refuses Read", () => {
    expect(w.refusal({ tool: "Read", input: { file_path: join(w.project, "docs", "a.md") } })).not.toBeNull();
  });
  it("allows the plugin's tools and the same task again", () => {
    for (const call of ours) expect(w.refusal(call), call.tool).toBeNull();
    expect(w.refusal(tool("task_accept", { task_id: TASK }))).toBeNull();
    expect(w.stateName()).toBe("accepting");
  });
  it.each(PROJECT_READS)("refuses %s, because nobody knows yet for whom it reads", (name) => {
    expect(w.refusal(tool(name))).toMatch(/being accepted/);
    expect(w.stateName()).toBe("accepting");
  });
  it("refuses another task", () => {
    expect(w.refusal(tool("task_accept", { task_id: OTHER }))).toContain(TASK);
    expect(w.read()).toMatchObject({ state: { task_id: TASK } });
  });
});

describe("reading from projects", () => {
  it.each(PROJECT_READS)("goes on to Claude Code's own rules without a file, in a task and in a question: %s", (name) => {
    expect(w.pre(tool(name))).toEqual({ code: 0, stdout: "", stderr: "" });
    for (const state of ["task", "question"] as const) {
      w.put({ state });
      expect(w.pre(tool(name)), state).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(w.stateName()).toBe(state);
    }
  });
  it.each(PROJECT_READS)("is refused once the question was handed over, until its turn ends: %s", (name) => {
    w.put({ state: "closing" });
    expect(w.refusal(tool(name))).toMatch(/this turn/);
    expect(w.refusal({ ...tool(name), extra: { agent_id: "a1", agent_type: "Explore" } })).toMatch(/this turn/);
  });
  it.each(PROJECT_READS)("is refused in a question when another server borrows the name: %s", (name) => {
    w.put({ state: "question" });
    expect(w.refusal({ ...tool(name), extra: { mcp_server: { name: "plugin:reachpath:reachpath", source: "user" } } })).not.toBeNull();
  });
  it.each(PROJECT_READS)("is refused while the state cannot be read: %s", (name) => {
    w.putRaw("{");
    expect(w.refusal(tool(name))).toMatch(/cannot be read/);
  });
});

describe.each(["question", "closing"] as const)("%s", (state) => {
  beforeEach(() => w.put({ state }));
  const at = (...parts: string[]) => join(w.project, ...parts);
  it.each(FORBIDDEN)("refuses %s", (name) => {
    const reason = w.refusal({ tool: name });
    if (state === "question") expect(reason).toBe(QUESTION_REASON);
    else expect(reason).toMatch(/this turn/);
  });
  it("allows the plugin's tools and ToolSearch", () => {
    for (const call of ours) expect(w.refusal(call), call.tool).toBeNull();
    expect(w.refusal({ tool: "ToolSearch", input: { query: "x" } })).toBeNull();
  });
  it("reads only in the shared folders", () => {
    const read = (file_path: unknown) => w.refusal({ tool: "Read", input: { file_path } });
    expect(read(at("docs", "a.md"))).toBeNull();
    expect(read(at("docs", "deep", "b.md"))).toBeNull();
    for (const bad of [at("src", "main.ts"), at("docs", "none.md"), at("..", "demo2", "x.md"), at(".git", "config"), undefined, 5, [at("docs", "a.md")]]) {
      expect(read(bad), String(bad)).not.toBeNull();
    }
  });
  it("lists names only in the shared folders", () => {
    const glob = (input: Record<string, unknown>) => w.refusal({ tool: "Glob", input });
    expect(glob({ pattern: "**/*.md", path: at("docs") })).toBeNull();
    expect(glob({ pattern: "*.{md,txt}", path: "docs" })).toBeNull();
    expect(glob({ pattern: "**/*.md" })).not.toBeNull(); // the window's folder is not shared
    expect(glob({ pattern: "**/*.md", path: at("src") })).not.toBeNull();
    expect(glob({ pattern: "../src/*", path: at("docs") })).not.toBeNull();
    expect(glob({ pattern: "/etc/*", path: at("docs") })).not.toBeNull();
    expect(glob({ path: at("docs") })).not.toBeNull();
    expect(glob({ pattern: "*", path: 5 })).not.toBeNull();
  });
  it("searches without showing content", () => {
    const grep = (input: Record<string, unknown>) => w.refusal({ tool: "Grep", input: { pattern: "x", path: at("docs"), ...input } });
    expect(grep({})).toBeNull(); // files_with_matches is the documented default
    expect(grep({ output_mode: "files_with_matches" })).toBeNull();
    expect(grep({ output_mode: "count", glob: "*.md" })).toBeNull();
    expect(grep({ output_mode: "content" })).not.toBeNull();
    expect(grep({ output_mode: "Content" })).not.toBeNull();
    expect(grep({ output_mode: null })).not.toBeNull();
    expect(grep({ path: at("src") })).not.toBeNull();
    expect(grep({ path: undefined })).not.toBeNull();
    expect(grep({ glob: "../*" })).not.toBeNull();
    expect(grep({ glob: 5 })).not.toBeNull();
  });
  it("applies to subagents and other callers alike", () => {
    for (const extra of [{ agent_id: "a1", agent_type: "Explore" }, { agent_type: "reviewer" }]) {
      expect(w.refusal({ tool: "Bash", input: { command: "ls" }, extra })).not.toBeNull();
      expect(w.refusal({ tool: "Read", input: { file_path: at("docs", "a.md") }, extra })).toBeNull();
    }
  });
  it.each(["bypassPermissions", "acceptEdits", "plan", "auto", "dontAsk"])("applies in %s", (permission_mode) => {
    expect(w.refusal({ tool: "Bash", extra: { permission_mode } })).not.toBeNull();
  });
  it("refuses a server that only borrows the plugin's name", () => {
    for (const mcp_server of [{ name: "plugin_reachpath_reachpath", source: "project" }, { name: "plugin:reachpath:reachpath", source: "user" }, 5, null]) {
      expect(w.refusal({ ...tool("crm_get"), extra: { mcp_server } })).not.toBeNull();
    }
  });
  it("trusts the name when an older Claude Code does not say where the server came from", () => {
    expect(w.refusal({ ...tool("crm_get"), extra: { mcp_server: undefined } })).toBeNull();
  });
  it("hands over files only from the shared folders", () => {
    const finish = (files: unknown) => w.refusal(tool("task_finish", { task_id: TASK, outcome: "done", answer: "x", files }));
    expect(finish([])).toBeNull();
    expect(finish(["docs/a.md"])).toBeNull();
    expect(finish(["docs/a.md", "src/main.ts"])).not.toBeNull();
    expect(finish("src/main.ts")).not.toBeNull();
    expect(finish([5])).not.toBeNull();
  });
  it("reads names of files to hand over from the project, wherever the window moved", () => {
    const from = (cwd: string, file: string) =>
      w.refusal({ ...tool("task_finish", { task_id: TASK, files: [file] }), extra: { cwd } });
    expect(from(at("docs"), "docs/a.md")).toBeNull();
    expect(from(at("docs"), "a.md")).not.toBeNull();
  });
});

describe("searching near secrets", () => {
  // The list of matching files alone would let a question guess a secret letter by letter.
  it("refuses a search that would look inside a secret", () => {
    w.put({ state: "question", read_roots: [w.project] });
    const grep = (path: string) => w.refusal({ tool: "Grep", input: { pattern: "^KEY=a", path: join(w.project, path) } });
    expect(grep("mixed")).toMatch(/subfolder/);
    expect(grep(".")).toMatch(/subfolder/);
    expect(grep("docs")).toBeNull();
    expect(grep("mixed/a.md")).toBeNull();
    expect(grep("mixed/.env")).toBe(QUESTION_REASON);
  });
});

describe("question limits", () => {
  it("cannot read anything without shared folders", () => {
    w.put({ state: "question", read_roots: [] });
    expect(w.refusal({ tool: "Read", input: { file_path: join(w.project, "docs", "a.md") } })).toBe(QUESTION_REASON);
  });
  it("repeats the same task without loosening, and refuses another", () => {
    w.put({ state: "question" });
    expect(w.refusal(tool("task_accept", { task_id: TASK }))).toBeNull();
    expect(w.stateName()).toBe("question");
    expect(w.refusal(tool("task_accept", { task_id: OTHER }))).toContain(TASK);
  });
  it("accepts nothing while closing", () => {
    w.put({ state: "closing" });
    expect(w.refusal(tool("task_accept", { task_id: TASK }))).toMatch(/this turn/);
    expect(w.refusal(tool("task_accept", { task_id: OTHER }))).toMatch(/this turn/);
    expect(w.stateName()).toBe("closing");
  });
});

describe("task", () => {
  beforeEach(() => w.put({ state: "task" }));
  it.each(FORBIDDEN)("lets %s through", (name) => expect(w.refusal({ tool: name })).toBeNull());
  it("allows one task at a time", () => {
    expect(w.refusal(tool("task_accept", { task_id: TASK }))).toBeNull();
    expect(w.stateName()).toBe("task");
    expect(w.refusal(tool("task_accept", { task_id: OTHER }))).toContain(TASK);
  });
});

describe.each([
  ["cut short", "{"],
  ["empty", ""],
  ["newer", JSON.stringify({ v: 2, state: "task", task_id: TASK, read_roots: [] })],
  ["unknown state", JSON.stringify({ v: 1, state: "free", task_id: TASK, read_roots: [], permission_mode: "default", updated_at: "" })],
])("a file that is %s", (_name, text) => {
  beforeEach(() => w.putRaw(text));
  it("refuses everything except what /reachpath:stop needs", () => {
    const calls: Call[] = [
      ...FORBIDDEN.map((name) => ({ tool: name })),
      { tool: "ToolSearch" },
      { tool: "Read", input: { file_path: join(w.project, "docs", "a.md") } },
      ...ours.filter((call) => ![`${PREFIX}task_release`, `${PREFIX}tasks_list`].includes(call.tool)),
      { ...tool("tasks_list"), extra: { mcp_server: { name: "reachpath", source: "user" } } },
      tool("task_accept", { task_id: TASK }),
    ];
    for (const call of calls) expect(w.refusal(call), call.tool).toMatch(/cannot be read/);
    expect(w.refusal(tool("tasks_list"))).toBeNull();
    expect(w.refusal(tool("task_release", { task_id: TASK }))).toBeNull();
  });
  it("recovers through task_release at the end of the turn", () => {
    w.post(tool("task_release", { task_id: TASK }), { ok: true, state: "queued" });
    expect(w.stateName()).toBe("closing");
    w.nextPrompt();
    expect(w.refusal({ tool: "Bash" })).toBeNull();
    expect(w.stateName()).toBe("none");
  });
  it("is not touched by the other events, not even the end of the session", () => {
    w.post(tool("task_finish", { task_id: TASK }), { ok: true });
    w.fail(tool("task_finish", { task_id: TASK }), "task_closed");
    w.run("permission", w.body("PermissionRequest", { tool_name: "Bash", tool_input: {} }));
    w.stop();
    expect(w.stateName()).toBe("unreadable");
    w.run("end", w.body("SessionEnd", { reason: "other" }));
    expect(w.stateName()).toBe("unreadable");
  });
});
