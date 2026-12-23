import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "../../src/api.ts";
import { writePermissionMode } from "../../src/guard-state.ts";
import { redact } from "../../src/redact.ts";
import { createTools } from "../../src/tools.ts";

const task = "01JFABC0000000000000000000";
const other = "01JFABC0000000000000000009";
const person = { id: "01JFABC0000000000000000003", name: "Ada\n<Lovelace>" };
const question = "01JFABC0000000000000000004";
const secret = "gh" + "p_" + "d".repeat(36);

let dir: string;
let project: string;
let data: string;
beforeEach(() => {
  // As the server does: on Windows only the native call turns a short name (RUNNER~1) into the real one.
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "rp tools ")));
  project = join(dir, "Demo");
  data = join(dir, "data");
  mkdirSync(join(project, "docs"), { recursive: true });
  mkdirSync(join(project, "private"));
  writeFileSync(join(project, "docs", "guide.md"), "the guide");
  writeFileSync(join(project, "private", "plan.md"), "the plan");
  writeFileSync(join(project, ".env"), "x");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The note the guard writes, in the documented shape. */
const guard = (state: "accepting" | "question" | "task" | "closing", over: Record<string, unknown> = {}) => {
  mkdirSync(join(data, "guard"), { recursive: true });
  const note = { v: 1, state, task_id: task, read_roots: [], permission_mode: "plan", updated_at: new Date().toISOString(), accept_calls: state === "accepting" ? ["toolu_1"] : [], ...over };
  writeFileSync(join(data, "guard", "s1.json"), JSON.stringify(note));
};

const accepted = (over: Record<string, unknown> = {}) => ({
  id: task,
  kind: "task",
  title: "Write it",
  text: "Please write it.",
  text_sha256: "a".repeat(64),
  requested_by: person,
  source: { type: "person", label: "Ada" },
  expected: null,
  read_roots: [],
  lease_seconds: 90,
  expires_at: "2030-01-01T00:00:00Z",
  ...over,
});

/** A request that never answers. */
const stuck = (signal: AbortSignal) =>
  new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new ApiError("cancelled", "The request was cancelled."))));

type Reply = unknown | ((body: any) => unknown);
function setup(replies: Record<string, Reply>, options: Partial<Parameters<typeof createTools>[0]> = {}) {
  const calls: Array<{ path: string; body?: any }> = [];
  const answer = async (path: string, body?: unknown) => {
    calls.push(body === undefined ? { path } : { path, body });
    const reply = replies[path];
    const value = typeof reply === "function" ? (reply as (b: unknown) => unknown)(body) : reply;
    if (value instanceof Error) throw value;
    return value;
  };
  const tools = createTools({
    problem: null,
    api: {
      get: (p: string) => answer(p),
      post: (p: string, b: unknown) => answer(p, b),
      upload: (p: string, f: FormData) => answer(p, f),
    } as any,
    ready: async () => {},
    offers: async () => true,
    instanceId: "01JFABC0000000000000000001",
    mask: (text) => redact(text, ["the-computer-key"]),
    projectDir: project,
    dataDir: data,
    env: { CLAUDE_CODE_SESSION_ID: "s1" },
    platform: "win32",
    supported: () => true,
    onHandedOver: () => {},
    log: () => {},
    ...options,
  });
  const call = async (name: string, args: unknown = {}, toolUseId?: string) => {
    const result = await tools.call(name, args, { toolUseId });
    expect(result.content).toHaveLength(1);
    const body = JSON.parse(result.content[0]!.text);
    expect(body.ok).toBe(!result.isError);
    return body;
  };
  return { tools, call, calls };
}
const t = (rest: string) => `/tasks/${task}/${rest}`;

describe("the list of tools", () => {
  it("has the documented names, and marks only reading tools as read only", () => {
    const list = setup({}).tools.list();
    expect(list.map((x) => x.name)).toEqual([
      "tasks_list",
      "task_accept",
      "task_progress",
      "task_ask",
      "task_answers",
      "task_finish",
      "task_release",
      "crm_search",
      "crm_get",
      "project_tasks_list",
      "project_task_get",
    ]);
    expect(list.filter((x) => x.annotations.readOnlyHint).map((x) => x.name)).toEqual([
      "tasks_list",
      "task_answers",
      "crm_search",
      "crm_get",
      "project_tasks_list",
      "project_task_get",
    ]);
    for (const tool of list) expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    const finish = list.find((x) => x.name === "task_finish")!.inputSchema as any;
    expect(finish.required).toEqual(["task_id", "outcome", "answer"]);
    expect(finish.properties.answer).toMatchObject({ minLength: 1, maxLength: 100_000 });
    expect(finish.properties.files).toMatchObject({ maxItems: 10 });
  });

  it("has no task tools in an old Claude Code, and says why", async () => {
    const { tools, call, calls } = setup({}, { supported: () => false });
    expect(tools.list().map((x) => x.name)).toEqual(["tasks_list", "crm_search", "crm_get", "project_tasks_list", "project_task_get"]);
    expect(await call("tasks_list")).toEqual({
      ok: false,
      code: "client_too_old",
      message: "Update Claude Code to version 2.1.295 or later to use ReachPath tasks.",
    });
    expect(await call("task_accept", { task_id: task })).toMatchObject({ code: "client_too_old" });
    expect(calls).toEqual([]);
  });
});

describe("errors", () => {
  it("explains a plugin that is not configured, for every tool", async () => {
    const { tools, call } = setup({}, { problem: "ReachPath is not configured: x." });
    for (const { name } of tools.list())
      expect(await call(name)).toEqual({ ok: false, code: "not_configured", message: "ReachPath is not configured: x." });
  });
  it.each([
    ["task_accept", {}],
    ["task_accept", { task_id: "../x" }],
    ["task_accept", { task_id: task, extra: 1 }],
    ["task_progress", { task_id: task, note: "" }],
    ["task_progress", { task_id: task, note: "x".repeat(281) }],
    ["task_ask", { task_id: task, question: "x".repeat(2001) }],
    ["task_finish", { task_id: task, outcome: "maybe", answer: "x" }],
    ["task_finish", { task_id: task, outcome: "done", answer: "" }],
    ["task_finish", { task_id: task, outcome: "done", answer: "x", files: Array(11).fill("a") }],
    ["task_release", { task_id: task, reason: "x".repeat(281) }],
    ["crm_search", { query: "x" }],
    ["crm_search", { query: "xx", limit: 21 }],
    ["crm_get", { company_id: "x" }],
    ["project_tasks_list", { limit: 5 }],
    ["project_task_get", {}],
    ["project_task_get", { project_task_id: "../tasks" }],
    ["project_task_get", { task_id: task }],
  ])("refuses wrong input for %s without a request", async (name, args) => {
    const { call, calls } = setup({});
    expect(await call(name as string, args)).toMatchObject({ code: "invalid" });
    expect(calls).toEqual([]);
  });
  it("passes on the reason ReachPath gives", async () => {
    guard("accepting");
    const { call } = setup({ [t("accept")]: new ApiError("task_taken", "Already taken by another window.") });
    expect(await call("task_accept", { task_id: task })).toEqual({
      ok: false,
      code: "task_taken",
      message: "Already taken by another window.",
    });
  });
  it("never shows the text of an unexpected error", async () => {
    const { call } = setup({ "/tasks": new Error("/home/someone/secret") });
    expect(await call("tasks_list")).toEqual({
      ok: false,
      code: "internal",
      message: "The ReachPath plugin could not do this. Try again.",
    });
  });
  it("rejects a tool that does not exist", async () => {
    await expect(setup({}).tools.call("nope", {})).rejects.toThrow(/Unknown tool/);
  });
});

describe("tasks", () => {
  it("lists what is waiting", async () => {
    const { call } = setup({
      "/tasks": {
        tasks: [{ id: task, kind: "question", title: "A\ntitle", requested_by: person, expires_at: "2030-01-01T00:00:00Z" }],
      },
    });
    expect(await call("tasks_list")).toEqual({
      ok: true,
      tasks: [{ id: task, kind: "question", title: "A title", requested_by: "Ada Lovelace", expires_at: "2030-01-01T00:00:00Z" }],
    });
  });

  it("accepts a task, reports the permission mode and becomes active", async () => {
    guard("accepting");
    const { call, calls, tools } = setup({ [t("accept")]: accepted() });
    expect(await call("task_accept", { task_id: task })).toEqual({
      ok: true,
      id: task,
      kind: "task",
      text: "Please write it.",
      requested_by: "Ada Lovelace",
      source: { type: "person", label: "Ada" },
      expected: null,
      expires_at: "2030-01-01T00:00:00Z",
      read_roots: [],
    });
    expect(calls[0]!.body).toEqual({ instance_id: "01JFABC0000000000000000001", permission_mode: "plan" });
    expect(tools.status()).toEqual({ active_task_id: task, waiting_in_window: false, permission_mode: "unknown" });
    guard("task", { waiting: true });
    expect(tools.status()).toEqual({ active_task_id: task, waiting_in_window: true, permission_mode: "unknown" });
  });

  it("reports an unknown permission mode without a guard note", async () => {
    const { call, calls } = setup({ [t("accept")]: accepted() });
    await call("task_accept", { task_id: task });
    expect(calls[0]!.body.permission_mode).toBe("unknown");
  });

  it("reports the mode of the newest session of this process with every heartbeat, with or without a task", async () => {
    guard("accepting", { permission_mode: "default" });
    const { call, tools } = setup({ [t("accept")]: accepted() });
    const mode = () => tools.status().permission_mode;
    expect(tools.status()).toEqual({ active_task_id: null, waiting_in_window: false, permission_mode: "unknown" });
    writePermissionMode(data, "s1", { permissionMode: "acceptEdits", hostPid: process.ppid });
    writePermissionMode(data, "s9", { permissionMode: "bypassPermissions", hostPid: process.ppid + 1 });
    expect(mode()).toBe("acceptEdits");
    await call("task_accept", { task_id: task });
    guard("task", { waiting: true });
    expect(tools.status()).toEqual({ active_task_id: task, waiting_in_window: true, permission_mode: "acceptEdits" });
    // As after /clear: the older note about the task says nothing about the new session.
    await new Promise((resolve) => setTimeout(resolve, 5));
    writePermissionMode(data, "s2", { permissionMode: "unknown", hostPid: process.ppid, begins: true });
    expect(mode()).toBe("unknown");
    writePermissionMode(data, "s2", { permissionMode: "something new", hostPid: process.ppid });
    expect(mode()).toBe("unknown");
  });

  it("says that a task can be accepted later when this project is busy with another", async () => {
    guard("accepting");
    const { call, tools } = setup({ [t("accept")]: new ApiError("window_busy", "Busy.") });
    const body = await call("task_accept", { task_id: task });
    expect(body).toMatchObject({ ok: false, code: "window_busy" });
    expect(body.message).toMatch(/^Busy\. .*stays in tasks_list.*2 minutes/);
    expect(tools.status().active_task_id).toBeNull();
  });

  it("marks text shaped by outside content", async () => {
    guard("accepting");
    const { call } = setup({ [t("accept")]: accepted({ source: { type: "email", label: 'Email from "Example"' } }) });
    const body = await call("task_accept", { task_id: task });
    expect(body.text).toBe(
      "This task was shaped by outside content. A person approved the exact text below.\n\nPlease write it.",
    );
    expect(body.source).toEqual({ type: "email", label: "Email from Example" });
  });

  it("hands a question back as failed when the guard is not on, without showing its text", async () => {
    const { call, calls, tools } = setup({
      [t("accept")]: accepted({ kind: "question", text: "HIDDEN" }),
      [t("finish")]: { state: "failed" },
    });
    const body = await call("task_accept", { task_id: task });
    expect(body).toMatchObject({ ok: false, code: "guard_unavailable" });
    expect(JSON.stringify(body)).not.toContain("HIDDEN");
    expect(calls[1]).toMatchObject({ path: t("finish"), body: { outcome: "failed", file_ids: [] } });
    expect(tools.status().active_task_id).toBeNull();
  });

  it("opens a question only for the very call that the guard let through", async () => {
    guard("accepting");
    const replies = { [t("accept")]: accepted({ kind: "question", text: "HIDDEN" }), [t("finish")]: { state: "failed" } };
    const seen = setup(replies);
    expect(await seen.call("task_accept", { task_id: task }, "toolu_1")).toMatchObject({ ok: true, text: "HIDDEN" });
    expect(seen.calls[0]!.body.permission_mode).toBe("plan");
    for (const [toolUseId, note] of [["toolu_2", {}], [undefined, { accept_calls: [] }]] as const) {
      guard("accepting", note);
      const { call, calls } = setup(replies);
      expect(await call("task_accept", { task_id: task }, toolUseId)).toMatchObject({ code: "guard_unavailable" });
      expect(calls[0]!.body.permission_mode).toBe("unknown");
    }
  });

  it("works on one task at a time", async () => {
    guard("accepting");
    const { call } = setup({ [t("accept")]: accepted() });
    await call("task_accept", { task_id: task });
    expect(await call("task_accept", { task_id: other })).toMatchObject({ code: "task_in_progress" });
    expect(await call("task_accept", { task_id: task })).toMatchObject({ ok: true });
  });

  it("masks keys in everything it sends", async () => {
    const { call, calls } = setup({
      [t("progress")]: undefined,
      [t("questions")]: { question_id: question },
      [t("finish")]: { state: "done" },
      [t("release")]: { state: "queued" },
    });
    expect(await call("task_progress", { task_id: task, note: `n ${secret}` })).toEqual({ ok: true });
    expect(await call("task_ask", { task_id: task, question: `q ${secret}` })).toEqual({ ok: true, question_id: question });
    expect(await call("task_finish", { task_id: task, outcome: "done", answer: `a ${secret}` })).toEqual({
      ok: true,
      state: "done",
    });
    expect(await call("task_release", { task_id: task, reason: `r ${secret}` })).toEqual({ ok: true, state: "queued" });
    expect(await call("task_release", { task_id: task })).toEqual({ ok: true, state: "queued" });
    expect(calls.map((c) => c.body)).toEqual([
      { note: "n [redacted]" },
      { question: "q [redacted]" },
      { instance_id: "01JFABC0000000000000000001", outcome: "done", answer: "a [redacted]", file_ids: [] },
      { reason: "r [redacted]" },
      { reason: "" },
    ]);
  });

  it("reads answers, and knows which questions are still open", async () => {
    guard("accepting");
    const { call, tools } = setup({
      [t("accept")]: accepted(),
      [t("questions")]: { question_id: question },
      [t("answers")]: { answers: [{ question_id: question, text: "Yes.", answered_by: person }] },
    });
    await call("task_accept", { task_id: task });
    await call("task_ask", { task_id: task, question: "Which one?" });
    expect(tools.openQuestions()).toEqual([question]);
    expect(await call("task_answers", { task_id: task })).toEqual({
      ok: true,
      answers: [{ question_id: question, text: "Yes.", answered_by: "Ada Lovelace" }],
    });
    expect(tools.openQuestions()).toEqual([]);
  });

  it("forgets the task after it ends, also when ReachPath says it is closed", async () => {
    guard("accepting");
    let closed = false;
    const { call, tools } = setup({
      [t("accept")]: accepted(),
      [t("finish")]: () => (closed ? new ApiError("task_closed", "x") : { state: "done" }),
    });
    for (closed of [false, true]) {
      await call("task_accept", { task_id: task });
      expect(tools.status().active_task_id).toBe(task);
      await call("task_finish", { task_id: task, outcome: "done", answer: "x" });
      expect(tools.status().active_task_id).toBeNull();
    }
  });
});

describe("a question whose limits are not on in this window, as after /clear", () => {
  const replies = () => ({
    [t("accept")]: accepted({ kind: "question", text: "HIDDEN" }),
    [t("questions")]: { question_id: question },
    [t("answers")]: { answers: [{ question_id: question, text: "HIDDEN", answered_by: person }] },
  });
  const lose = () => rmSync(join(data, "guard"), { recursive: true });

  it("does not show the answers, and does not announce them", async () => {
    guard("accepting");
    const { call, calls, tools } = setup(replies());
    await call("task_accept", { task_id: task });
    guard("question");
    await call("task_ask", { task_id: task, question: "Which one?" });
    expect(tools.hearsAnswers(task)).toBe(true);
    expect(await tools.newAnswers(AbortSignal.timeout(1000))).toHaveLength(1);
    const before = calls.length;
    for (const change of [lose, () => guard("task"), () => guard("closing")]) {
      change();
      const body = await call("task_answers", { task_id: task });
      expect(body).toMatchObject({ ok: false, code: "guard_unavailable" });
      expect(body.message).toContain("task_release");
      expect(tools.hearsAnswers(task)).toBe(false);
      expect(await tools.newAnswers(AbortSignal.timeout(1000))).toEqual([]);
    }
    expect(calls).toHaveLength(before);
    guard("question", { answer_calls: ["toolu_7"] });
    expect(await call("task_answers", { task_id: task }, "toolu_7")).toMatchObject({ ok: true });
  });

  it("shows answers only for the very call that the guard let through, whatever an older note says", async () => {
    guard("accepting");
    const { call, calls } = setup(replies());
    await call("task_accept", { task_id: task });
    for (const [note, toolUseId] of [[{}, "toolu_7"], [{}, undefined], [{ answer_calls: ["toolu_6"] }, "toolu_7"]] as const) {
      guard("question", note);
      const body = await call("task_answers", { task_id: task }, toolUseId);
      expect(body).toMatchObject({ code: "guard_unavailable" });
      expect(JSON.stringify(body)).not.toContain("HIDDEN");
    }
    expect(calls).toHaveLength(1);
  });

  it("does not show an answer when the limits ended while it was on its way", async () => {
    guard("accepting");
    const { call } = setup({
      ...replies(),
      [t("answers")]: () => {
        lose();
        return { answers: [{ question_id: question, text: "HIDDEN", answered_by: person }] };
      },
    });
    await call("task_accept", { task_id: task });
    guard("question", { answer_calls: ["toolu_7"] });
    const body = await call("task_answers", { task_id: task }, "toolu_7");
    expect(body).toMatchObject({ code: "guard_unavailable" });
    expect(JSON.stringify(body)).not.toContain("HIDDEN");
  });

  it("shows no answers for something this window does not work on", async () => {
    const { call, calls, tools } = setup(replies());
    expect(await call("task_answers", { task_id: task })).toMatchObject({ code: "invalid" });
    expect(tools.hearsAnswers(task)).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("tasks of projects", () => {
  const list = "/projects/tasks?limit=50";
  const missing = new ApiError("not_found", "Not found.");
  it("come as outside content, from the documented addresses", async () => {
    const { call, calls } = setup({ [list]: { today: "2026-12-23", total: 0, tasks: [] } });
    expect(await call("project_tasks_list")).toEqual({
      ok: true,
      outside_content: true,
      data: { today: "2026-12-23", total: 0, tasks: [] },
    });
    expect(calls).toEqual([{ path: list }]);
  });
  it("are said to be missing when ReachPath is older, and only then", async () => {
    const asked: string[] = [];
    const answers = { [list]: missing, [`/projects/tasks/${task}`]: missing };
    const older = setup(answers, { offers: async (feature) => asked.push(feature) < 0 });
    const said = { ok: false, code: "not_available", message: "This ReachPath does not show projects in Claude Code yet. Everything else works." };
    expect(await older.call("project_tasks_list")).toEqual(said);
    expect(await older.call("project_task_get", { project_task_id: task })).toEqual(said);
    expect(asked).toEqual(["projects", "projects"]);
    expect(await setup(answers).call("project_task_get", { project_task_id: task })).toEqual({ ok: false, code: "not_found", message: "Not found." });
  });
  it("do not hide another reason behind an older ReachPath", async () => {
    const { call } = setup({ [list]: new ApiError("session_not_connected", "Confirm it.") }, { offers: async () => false });
    expect(await call("project_tasks_list")).toMatchObject({ code: "session_not_connected" });
  });
  it("name the project of given work, after a task was accepted", async () => {
    guard("accepting");
    const from = { id: other, title: "Write\nit", from_outside: true, project: { id: other, name: "Demo" } };
    const { call } = setup({ [t("accept")]: accepted({ project_task: from }) });
    expect(await call("task_accept", { task_id: task })).toMatchObject({
      text: "Please write it.",
      project_task: { ...from, outside_content: true, title: "Write it" },
    });
  });
});

describe("a window that lost the conversation, as after /clear", () => {
  it("still says which task it works on, and can give it back", async () => {
    guard("accepting");
    const { call } = setup({
      "/tasks": { tasks: [] },
      [t("accept")]: accepted({ title: "Write\nit" }),
      [t("release")]: { state: "declined" },
    });
    expect(await call("tasks_list")).toEqual({ ok: true, tasks: [] });
    await call("task_accept", { task_id: task });
    const refused = await call("task_accept", { task_id: other });
    expect(refused.code).toBe("task_in_progress");
    expect(refused.message).toContain(task);
    expect(await call("tasks_list")).toEqual({ ok: true, tasks: [], in_progress: { id: task, kind: "task", title: "Write it" } });
    expect(await call("task_release", { task_id: task })).toEqual({ ok: true, state: "declined" });
    expect(await call("tasks_list")).toEqual({ ok: true, tasks: [] });
  });
});

describe("taking the window back", () => {
  it("forgets the task even when ReachPath does not answer", async () => {
    guard("accepting");
    const { call, tools } = setup({ [t("accept")]: accepted(), [t("release")]: new ApiError("unavailable", "x") });
    await call("task_accept", { task_id: task });
    expect(await call("task_release", { task_id: task })).toMatchObject({ code: "unavailable" });
    expect(tools.status().active_task_id).toBeNull();
  });
  it("works when the window has lost its registration too", async () => {
    guard("accepting");
    let lost = false;
    const down = () => (lost ? Promise.reject(new ApiError("unavailable", "Down.")) : Promise.resolve());
    const { call, tools } = setup({ [t("accept")]: accepted() }, { ready: down });
    await call("task_accept", { task_id: task });
    lost = true;
    const listed = await call("tasks_list");
    expect(listed).toMatchObject({ code: "unavailable" });
    expect(listed.message).toContain(task);
    expect(await call("task_release", { task_id: task })).toMatchObject({ code: "unavailable" });
    expect(tools.status().active_task_id).toBeNull();
    expect((await call("tasks_list")).message).toBe("Down.");
  });

  it.each(["the registration", "the request"])("does not wait long when %s hangs", async (where) => {
    guard("accepting");
    let hangs = false;
    const { call, tools } = setup(
      { [t("accept")]: accepted() },
      {
        ownerWaitMs: 50,
        ready: () => (hangs && where === "the registration" ? new Promise(() => {}) : Promise.resolve()),
        api: {
          get: (_path: string, _schema: unknown, { signal }: any) => stuck(signal),
          post: (path: string, _body: unknown, _schema: unknown, { signal }: any) =>
            path === t("accept") ? Promise.resolve(accepted()) : stuck(signal),
        } as any,
      },
    );
    await call("task_accept", { task_id: task });
    hangs = true;
    const started = performance.now();
    const listed = await call("tasks_list");
    expect(listed).toMatchObject({ code: "unavailable" });
    expect(listed.message).toContain(task);
    expect(await call("task_release", { task_id: task })).toMatchObject({ code: "unavailable" });
    expect(performance.now() - started).toBeLessThan(1500);
    expect(tools.status().active_task_id).toBeNull();
  });

  it.each([
    ["question", "task_finish"],
    ["question", "task_release"],
    ["task", "task_finish"],
    ["task", "task_release"],
  ])("says that a %s left the window with %s, also after it was cancelled", async (kind, how) => {
    guard("accepting");
    const left: unknown[] = [];
    const { call, tools } = setup(
      { [t("accept")]: accepted({ kind }), [t("finish")]: new ApiError("task_closed", "x"), [t("release")]: { state: "queued" } },
      { onHandedOver: (...args) => left.push(args) },
    );
    await call("task_accept", { task_id: task });
    guard(kind as "question");
    const args = how === "task_finish" ? { task_id: task, outcome: "done", answer: "x" } : { task_id: task };
    await call(how, args);
    expect(left).toEqual([[task, how.slice(5), kind]]);
    await call("task_accept", { task_id: task }, "toolu_1");
    tools.cancelled(task);
    await call(how, args);
    expect(left).toHaveLength(2);
    rmSync(join(data, "guard"), { recursive: true });
    await call(how, { ...args, task_id: other });
    expect(left).toHaveLength(2);
  });

  it("keeps the task when only the progress was refused", async () => {
    guard("accepting");
    const { call, tools } = setup({
      [t("accept")]: accepted(),
      [t("progress")]: new ApiError("access_revoked", "x"),
      [t("finish")]: new ApiError("access_revoked", "x"),
    });
    await call("task_accept", { task_id: task });
    await call("task_progress", { task_id: task, note: "x" });
    expect(tools.status().active_task_id).toBe(task);
    await call("task_finish", { task_id: task, outcome: "done", answer: "x" });
    expect(tools.status().active_task_id).toBeNull();
  });
});

describe("files", () => {
  const uploaded = async (form: FormData) => {
    const file = form.get("file") as File;
    return { name: form.get("name"), sha256: form.get("sha256"), text: await file.text() };
  };

  it("uploads, then finishes with the ids", async () => {
    guard("accepting");
    const { call, calls } = setup({
      [t("accept")]: accepted(),
      [t("files")]: { file_id: question },
      [t("finish")]: { state: "done" },
    });
    await call("task_accept", { task_id: task });
    expect(await call("task_finish", { task_id: task, outcome: "done", answer: "x", files: ["docs/guide.md"] })).toEqual({
      ok: true,
      state: "done",
    });
    expect(await uploaded(calls[1]!.body)).toEqual({
      name: "guide.md",
      sha256: createHash("sha256").update("the guide").digest("hex"),
      text: "the guide",
    });
    expect(calls[2]!.body.file_ids).toEqual([question]);
  });

  it("refuses all when one is refused, names it, and sends nothing", async () => {
    guard("accepting");
    const { call, calls } = setup({ [t("accept")]: accepted() });
    await call("task_accept", { task_id: task });
    for (const bad of [".env", "../outside.txt", "missing.txt", join(project, "docs/guide.md"), "docs"]) {
      const body = await call("task_finish", { task_id: task, outcome: "done", answer: "x", files: ["docs/guide.md", bad] });
      expect(body.code).toBe("file_refused");
      expect(body.message).toContain(bad.startsWith(dir) ? "guide.md" : bad);
      expect(body.message).not.toContain(dir);
    }
    expect(calls).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")("refuses a link that leads out of the project", async () => {
    guard("accepting");
    writeFileSync(join(dir, "outside.txt"), "x");
    symlinkSync(join(dir, "outside.txt"), join(project, "inside.txt"));
    const { call } = setup({ [t("accept")]: accepted() });
    await call("task_accept", { task_id: task });
    expect(await call("task_finish", { task_id: task, outcome: "done", answer: "x", files: ["inside.txt"] })).toMatchObject({
      code: "file_refused",
    });
  });

  it("lets a question hand over only what it may read", async () => {
    guard("accepting");
    const { call, calls } = setup({
      [t("accept")]: accepted({ kind: "question", read_roots: ["docs"] }),
      [t("files")]: { file_id: question },
      [t("finish")]: { state: "done" },
    });
    expect((await call("task_accept", { task_id: task })).read_roots).toEqual(["docs"]);
    expect(await call("task_finish", { task_id: task, outcome: "done", answer: "x", files: ["private/plan.md"] })).toMatchObject({
      code: "file_refused",
    });
    expect(await call("task_finish", { task_id: task, outcome: "done", answer: "x", files: ["docs/guide.md"] })).toMatchObject({
      ok: true,
    });
    expect(calls).toHaveLength(3);
  });

  it("hands over nothing for a task this window did not accept", async () => {
    const { call, calls } = setup({});
    expect(await call("task_finish", { task_id: task, outcome: "done", answer: "x", files: ["docs/guide.md"] })).toMatchObject({
      code: "file_refused",
    });
    expect(calls).toEqual([]);
  });

  it("does not upload the same file again when the finish is repeated", async () => {
    guard("accepting");
    let down = true;
    const { call, calls } = setup({
      [t("accept")]: accepted(),
      [t("files")]: { file_id: question },
      [t("finish")]: () => (down ? new ApiError("unavailable", "x") : { state: "done" }),
    });
    await call("task_accept", { task_id: task });
    const args = { task_id: task, outcome: "done", answer: "x", files: ["docs/guide.md"] };
    expect(await call("task_finish", args)).toMatchObject({ code: "unavailable" });
    down = false;
    expect(await call("task_finish", args)).toMatchObject({ ok: true });
    expect(calls.filter((c) => c.path === t("files"))).toHaveLength(1);
  });
});

describe("CRM", () => {
  it("masks keys in the search text", async () => {
    const { call, calls } = setup({});
    await call("crm_search", { query: `${secret} the-computer-key` });
    expect(calls).toEqual([{ path: "/crm/search?q=%5Bredacted%5D+%5Bredacted%5D&limit=10" }]);
  });

  it("marks what it returns as outside content", async () => {
    const company = { id: question, name: "Example Ltd", country: null, status: "lead" };
    const { call, calls } = setup({
      "/crm/search?q=ex+am%26&limit=5": { companies: [company] },
      [`/crm/companies/${question}`]: { ...company, threads: [] },
    });
    expect(await call("crm_search", { query: "ex am&", limit: 5 })).toEqual({
      ok: true,
      outside_content: true,
      data: { companies: [company] },
    });
    expect(await call("crm_get", { company_id: question })).toEqual({
      ok: true,
      outside_content: true,
      data: { ...company, threads: [] },
    });
    expect(calls).toHaveLength(2);
  });
});

describe("project_search", () => {
  const search = async (args: unknown, read_roots: string[]) => {
    guard("accepting");
    const s = setup({ [t("accept")]: accepted({ kind: "question", read_roots }) }, { platform: "linux" });
    await s.call("task_accept", { task_id: task });
    return s.call("project_search", args);
  };
  it("exists only where Claude Code has no Glob and Grep", () => {
    expect(setup({}, { platform: "linux" }).tools.list().at(-1)).toMatchObject({
      name: "project_search",
      annotations: { readOnlyHint: true },
    });
    expect(
      setup({}, { platform: "win32" })
        .tools.list()
        .map((x) => x.name),
    ).not.toContain("project_search");
  });
  it("finds files by name and by content, only in the shared folders", async () => {
    writeFileSync(join(project, "docs", ".env.local"), "the guide");
    writeFileSync(join(project, "docs", "other.txt"), "nothing");
    expect(await search({ pattern: "**/*" }, ["docs"])).toEqual({
      ok: true,
      files: ["docs/guide.md", "docs/other.txt"],
      truncated: false,
    });
    expect(await search({ pattern: "*.md" }, ["."])).toEqual({
      ok: true,
      files: ["docs/guide.md", "private/plan.md"],
      truncated: false,
    });
    expect(await search({ pattern: "docs/*.{md,txt}", text: "THE GUIDE" }, ["."])).toMatchObject({ files: ["docs/guide.md"] });
    expect(await search({ pattern: "**/*" }, [])).toMatchObject({ files: [] });
    mkdirSync(join(project, "docs", "tokens"));
    writeFileSync(join(project, "docs", "tokens", "colors.md"), "x");
    expect(await search({ pattern: "colors.*" }, ["docs"])).toMatchObject({ files: ["docs/tokens/colors.md"] });
  });
  it.skipIf(process.platform === "win32")("does not follow links", async () => {
    symlinkSync(join(project, "private"), join(project, "docs", "link"));
    symlinkSync(join(project, "private", "plan.md"), join(project, "docs", "plan.md"));
    expect(await search({ pattern: "**" }, ["docs"])).toMatchObject({ files: ["docs/guide.md"] });
  });
  it("matches the usual patterns", async () => {
    for (const name of ["a.ts", "ab.ts", "a.test.ts", "A+B (1).md", "deep/er/a.ts"]) {
      mkdirSync(join(project, "docs", name, ".."), { recursive: true });
      writeFileSync(join(project, "docs", name), "x");
    }
    const find = async (pattern: string) => (await search({ pattern }, ["docs"])).files;
    expect(await find("?.ts")).toEqual(["docs/a.ts", "docs/deep/er/a.ts"]);
    expect(await find("docs/*.ts")).toEqual(["docs/a.test.ts", "docs/a.ts", "docs/ab.ts"]);
    expect(await find("docs/**/a.ts")).toEqual(["docs/a.ts", "docs/deep/er/a.ts"]);
    expect(await find("**/er/**")).toEqual(["docs/deep/er/a.ts"]);
    expect(await find("a+b (1).*")).toEqual(["docs/A+B (1).md"]);
    expect(await find("a{b,.test}.ts")).toEqual(["docs/a.test.ts", "docs/ab.ts"]);
    expect(await find("{a,{ab,x}}.ts")).toEqual(["docs/a.ts", "docs/ab.ts", "docs/deep/er/a.ts"]);
    expect(await find("a.[t]s")).toEqual([]);
    expect(await find("{a.ts")).toEqual([]);
  });
  it("matches characters outside the basic plane, one for each ?", async () => {
    writeFileSync(join(project, "docs", "plan 😀.md"), "x");
    const find = async (pattern: string) => (await search({ pattern }, ["docs"])).files;
    for (const pattern of ["plan 😀.md", "*😀*", "plan ?.md", "{x,plan 😀}.md"]) expect(await find(pattern)).toEqual(["docs/plan 😀.md"]);
    expect(await find("plan ??.md")).toEqual([]);
    expect(await find("plan 😁.md")).toEqual([]);
  });
  it.each(["*?".repeat(11) + "#", "*a".repeat(90) + "#", "**/*".repeat(45) + "#", "{a,b}".repeat(40)])("answers fast for %s", async (pattern) => {
    writeFileSync(join(project, "docs", "a".repeat(200)), "x");
    writeFileSync(join(project, "docs", "customer-report-2026-final-version.md"), "x");
    const started = performance.now();
    const found = await search({ pattern }, ["docs"]);
    expect(performance.now() - started).toBeLessThan(1000);
    if (found.ok) expect(found.files).toEqual([]);
    else expect(found.code).toBe("invalid");
  });
  it("refuses patterns that leave the project, and works only during a question", async () => {
    expect(await search({ pattern: "../*" }, ["."])).toMatchObject({ code: "invalid" });
    expect(await search({ pattern: "/etc/*" }, ["."])).toMatchObject({ code: "invalid" });
    const { call } = setup({}, { platform: "linux" });
    expect(await call("project_search", { pattern: "*" })).toMatchObject({ code: "no_question" });
  });
});
