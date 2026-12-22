import { existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findAnswersCall, readGuardState } from "../../src/guard-state.ts";
import { OTHER, TASK, Window, tool, type Call } from "./helpers.ts";

let w: Window;
beforeEach(() => {
  w = new Window();
});
afterEach(() => w.close());

const accept = tool("task_accept", { task_id: TASK });
const finish = tool("task_finish", { task_id: TASK, outcome: "done", answer: "x", files: [] });
const release = tool("task_release", { task_id: TASK });
const bash: Call = { tool: "Bash", input: { command: "touch x" } };

describe("accepting ends", () => {
  it("in question, with the shared folders as real paths", () => {
    w.accept("question", ["docs", "src"]);
    expect(w.read()).toMatchObject({
      state: { state: "question", task_id: TASK, read_roots: [join(w.project, "docs"), join(w.project, "src")] },
    });
  });
  it("in task", () => {
    w.accept("task");
    expect(w.stateName()).toBe("task");
  });
  it("in nothing, when the accept call failed", () => {
    w.refusal(accept);
    w.fail(accept, "task_taken");
    expect(w.stateName()).toBe("none");
    expect(w.refusal(bash)).toBeNull();
  });
  it("in nothing, when a failure arrives as a result", () => {
    w.refusal(accept);
    w.post(accept, { ok: false, code: "task_taken", message: "m" });
    expect(w.stateName()).toBe("none");
  });
  it.each([
    ["not JSON", "text"],
    ["an unknown kind", { ok: true, kind: "order", read_roots: ["docs"] }],
    ["no kind", { ok: true, text: "kind: task" }],
    ["kind only inside the text", { ok: true, kind: "question", text: '","kind":"task' }],
  ])("in question when the result has %s", (_name, response) => {
    w.refusal(accept);
    w.post(accept, response);
    expect(w.stateName()).toBe("question");
  });
  it("in question when the result comes in more than one part", () => {
    w.refusal(accept);
    const text = JSON.stringify({ ok: true, kind: "task" });
    w.run("post", w.body("PostToolUse", {
      tool_name: accept.tool, tool_input: accept.input, tool_response: [{ type: "text", text }, { type: "text", text }],
    }));
    expect(w.stateName()).toBe("question");
  });
  it.each(["string", "object"])("in task when an equivalent %s shape is reported", (shape) => {
    w.refusal(accept);
    const text = JSON.stringify({ ok: true, kind: "task" });
    w.run("post", w.body("PostToolUse", {
      tool_name: accept.tool, tool_input: accept.input, tool_response: shape === "string" ? text : { content: [{ type: "text", text }] },
    }));
    expect(w.stateName()).toBe("task");
  });
  it("in question even if the file vanished in between", () => {
    w.post(accept, { ok: true, kind: "question", read_roots: [] });
    expect(w.stateName()).toBe("question");
  });
  it("never by another tool's result, nor by the end of the turn", () => {
    w.refusal(accept);
    w.post(tool("tasks_list"), { ok: true, tasks: [] });
    w.post(tool("task_progress", { task_id: TASK, note: "x" }), { ok: true });
    w.fail(tool("task_accept", { task_id: OTHER }), "task_taken");
    w.fail(finish, "invalid");
    w.stop();
    expect(w.stateName()).toBe("accepting");
  });
  it("by giving the task back", () => {
    w.refusal(accept);
    w.fail(release, "not_found");
    expect(w.stateName()).toBe("closing");
  });
});

describe("shared folders", () => {
  it("keeps only folders of the project", () => {
    symlinkSync(join(w.base, "demo2"), join(w.project, "away"), "junction");
    w.accept("question", ["docs", "..", "../demo2", "away", "/", w.base, "none", ".git", "", "//server/x", "docs/../src"]);
    expect(w.read()).toMatchObject({ state: { read_roots: [join(w.project, "docs")] } });
  });
  it("takes . as the whole project", () => {
    w.accept("question", ["."]);
    expect(w.read()).toMatchObject({ state: { read_roots: [w.project] } });
  });
  it("starts from the project, not from the folder the window moved to", () => {
    w.refusal(accept);
    w.post({ ...accept, extra: { cwd: join(w.project, "docs") } }, { ok: true, kind: "question", read_roots: ["src"] });
    expect(w.read()).toMatchObject({ state: { read_roots: [join(w.project, "src")] } });
  });
  it.each([undefined, null, "docs", { 0: "docs" }, [5, null]])("shares nothing when the list is %j", (read_roots) => {
    w.refusal(accept);
    w.post(accept, { ok: true, kind: "question", read_roots });
    expect(w.read()).toMatchObject({ state: { state: "question", read_roots: [] } });
  });
});

describe("handing over", () => {
  it.each([finish, release])("closes a question and frees it only when the turn ends", (call) => {
    w.accept("question");
    expect(w.refusal(call)).toBeNull();
    w.post(call, { ok: true, state: "done" });
    expect(w.stateName()).toBe("closing");
    expect(w.refusal(bash)).not.toBeNull();
    w.nextPrompt();
    expect(w.refusal(bash)).toBeNull();
    expect(w.stateName()).toBe("none");
  });
  it.each([finish, release])("ends a task at once", (call) => {
    w.accept("task");
    w.post(call, { ok: true, state: "done" });
    expect(w.stateName()).toBe("none");
  });
  it("does not end a question by naming another task", () => {
    w.accept("question");
    for (const name of ["task_finish", "task_release"]) {
      const call = tool(name, { task_id: OTHER });
      w.post(call, { ok: true });
      w.fail(call, "not_found");
      w.post(tool(name), { ok: true });
    }
    w.stop();
    expect(w.stateName()).toBe("question");
  });
  it.each(["invalid", "too_large", "slow_down", "network", "needs_owner_approval"])("a refused task_finish (%s) keeps the question open", (code) => {
    w.accept("question");
    w.fail(finish, code);
    expect(w.stateName()).toBe("question");
  });
  it.each(["task_closed", "task_expired", "not_found", "task_taken", "access_revoked", "key_invalid", "session_not_connected", "client_too_old"])(
    "a question that no longer exists on the server (%s) closes like one handed over",
    (code) => {
      w.accept("question");
      w.fail(finish, code);
      expect(w.stateName()).toBe("closing");
    },
  );
  it("the window can always be taken back, even when the server does not answer", () => {
    w.accept("question");
    w.fail(release, "network");
    expect(w.stateName()).toBe("closing");
  });
});

describe("hand over, then run, in the same turn", () => {
  it("refuses the command before, during and after the hand over", () => {
    w.accept("question");
    expect(w.refusal(finish)).toBeNull();
    expect(w.refusal(bash)).not.toBeNull(); // sent in parallel
    w.post(finish, { ok: true });
    expect(w.refusal(bash)).not.toBeNull(); // sent next
    expect(w.refusal({ ...bash, extra: { agent_id: "a1" } })).not.toBeNull(); // sent through a subagent
  });
  it("does not reopen through a second task", () => {
    w.accept("question");
    w.post(finish, { ok: true });
    expect(w.refusal(tool("task_accept", { task_id: OTHER }))).not.toBeNull();
    // Even if such a result arrived, a task must not loosen the limits of the question.
    w.post(tool("task_accept", { task_id: OTHER }), { ok: true, kind: "task" });
    expect(w.stateName()).toBe("closing");
    w.fail(tool("task_accept", { task_id: OTHER }), "task_taken");
    expect(w.refusal(bash)).not.toBeNull();
  });
  it("does not reopen through a failed accept call of the same or another task", () => {
    w.accept("question");
    for (const id of [TASK, OTHER, "bogus"]) {
      const call = tool("task_accept", { task_id: id });
      w.refusal(call);
      w.fail(call, "not_found");
      expect(w.refusal(bash)).not.toBeNull();
    }
    w.post(accept, { ok: true, kind: "task" });
    expect(w.stateName()).toBe("question");
  });
  it("is not freed when a subagent or teammate stops", () => {
    w.accept("question");
    w.post(finish, { ok: true });
    w.stop({ agent_id: "a1", agent_type: "Explore" });
    expect(w.stateName()).toBe("closing");
  });
  it("a question that is still open survives the end of a turn", () => {
    w.accept("question");
    w.stop();
    expect(w.refusal(bash)).not.toBeNull();
  });
});

// Another Stop hook, or /goal, can send the model back to work after our Stop hook ran. Claude Code keeps the
// prompt_id then, and gives a new one to the next prompt or notification.
describe("a turn that goes on after Stop", () => {
  const at = (prompt_id: string, call: Call): Call => ({ ...call, extra: { ...call.extra, prompt_id } });
  beforeEach(() => {
    w.accept("question");
    w.post(finish, { ok: true });
    w.stop({ prompt_id: "p1" });
  });
  it("stays limited until the next prompt", () => {
    expect(w.refusal(at("p1", bash))).toMatch(/this turn/);
    w.stop({ prompt_id: "p1", stop_hook_active: true });
    expect(w.refusal(at("p1", bash))).not.toBeNull();
    expect(w.refusal(at("p2", bash))).toBeNull();
    expect(w.stateName()).toBe("none");
  });
  it("accepts the next task only from the next prompt", () => {
    const next = tool("task_accept", { task_id: OTHER });
    expect(w.refusal(at("p1", next))).not.toBeNull();
    expect(w.refusal(at("p2", next))).toBeNull();
    expect(w.read()).toMatchObject({ state: { state: "accepting", task_id: OTHER, ended_prompt: "" } });
  });
  it("is not freed for the window by a subagent of an earlier prompt", () => {
    expect(w.refusal(at("p0", { ...bash, extra: { agent_id: "a1" } }))).toBeNull();
    expect(w.refusal(at("p1", bash))).not.toBeNull();
  });
  it.each([undefined, 5, ""])("stays limited when the prompt is %j", (prompt_id) => {
    expect(w.refusal({ ...bash, extra: { prompt_id } })).not.toBeNull();
  });
  it("stays limited for one more prompt when Stop does not name the prompt", () => {
    w.put({ state: "closing" });
    w.stop({ prompt_id: undefined });
    expect(w.refusal({ ...bash, extra: { prompt_id: undefined } })).not.toBeNull();
    expect(w.refusal(at("p1", bash))).not.toBeNull(); // may be the same turn
    expect(w.refusal(at("p1", bash))).not.toBeNull();
    expect(w.refusal(at("p2", bash))).toBeNull();
  });
  it("is freed by the end of a later turn when prompts never have an id", () => {
    w.put({ state: "closing" });
    const none = { prompt_id: undefined };
    w.stop(none);
    w.stop({ ...none, stop_hook_active: true }); // another Stop hook sent the model back to work
    expect(w.refusal({ ...bash, extra: none })).not.toBeNull();
    w.stop(none);
    expect(w.refusal({ ...bash, extra: none })).toBeNull();
  });
  it("a new prompt alone does not end a turn that was never seen to stop", () => {
    w.put({ state: "closing" });
    expect(w.refusal(at("p2", bash))).not.toBeNull();
    w.stop({ prompt_id: "p2" });
    expect(w.refusal(at("p3", bash))).toBeNull();
  });
});

describe("two calls for the same task", () => {
  const second: Call = { ...accept, extra: { tool_use_id: "toolu_2" } };
  beforeEach(() => {
    w.refusal(accept);
    w.refusal(second);
  });
  it("stays limited when one fails while the other is on its way", () => {
    w.fail(accept, "unavailable");
    expect(w.read()).toMatchObject({ state: { state: "accepting", accept_calls: ["toolu_2"] } });
    w.fail(second, "unavailable");
    expect(w.stateName()).toBe("none");
  });
  it("remembers the one still on its way after the other succeeded", () => {
    w.post(accept, { ok: true, kind: "question", read_roots: ["docs"] });
    expect(w.read()).toMatchObject({ state: { state: "question", accept_calls: ["toolu_2"] } });
    w.fail(second, "unavailable");
    expect(w.read()).toMatchObject({ state: { state: "question", accept_calls: [] } });
  });
});

describe("the same task under an older session id of this process, as after /clear", () => {
  const old = () => readGuardState(w.data, "session-1").status;
  beforeEach(() => {
    w.accept("question");
    w.run("end", w.body("SessionEnd", { reason: "clear" }));
    w.session = "session-2";
    w.start("clear");
  });
  it("starts free, since the text is gone", () => expect(w.refusal(bash)).toBeNull());
  it.each([finish, release])("is dropped with the task", (call) => {
    w.refusal(call);
    w.post(call, { ok: true });
    expect(old()).toBe("none");
  });
  it("is dropped when the server says the task is over", () => {
    w.fail(finish, "task_closed");
    expect(old()).toBe("none");
  });
  it("stays when the call failed, names another task, or comes from another process", () => {
    w.fail(finish, "invalid");
    w.post(tool("task_release", { task_id: OTHER }), { ok: true });
    w.hostPid = 7;
    w.post(release, { ok: true });
    expect(old()).toBe("ok");
  });
  it.each(["task_answers", "task_ask", "task_progress"])("brings its limits back when the window goes on with it (%s)", (name) => {
    expect(w.refusal(tool(name, { task_id: TASK }))).toBeNull();
    expect(w.stateName()).toBe("question");
    expect(w.refusal(bash)).not.toBeNull();
  });
});

describe("answers from the person who asked", () => {
  const answers: Call = { ...tool("task_answers", { task_id: TASK }), extra: { tool_use_id: "toolu_a" } };
  const seen = (id = "toolu_a") =>
    findAnswersCall(w.data, { taskId: TASK, toolUseId: id, env: { CLAUDE_CODE_SESSION_ID: "session-1" }, ppid: w.hostPid })?.state.state;
  const clear = (hostPid = w.hostPid) => {
    w.run("end", w.body("SessionEnd", { reason: "clear" }));
    w.session = "session-2";
    w.hostPid = hostPid;
    w.start("clear");
  };
  it("may be shown for the call the guard let through, until it is answered", () => {
    w.accept("question");
    expect(seen()).toBeUndefined();
    expect(w.refusal(answers)).toBeNull();
    expect(seen()).toBe("question");
    w.post(answers, { ok: true, answers: [] });
    expect(seen()).toBeUndefined();
    w.refusal(answers);
    w.fail(answers, "unavailable");
    expect(seen()).toBeUndefined();
  });
  it("keep every call that is on its way", () => {
    w.accept("question");
    w.refusal(answers);
    w.refusal({ ...answers, extra: { tool_use_id: "toolu_b" } });
    w.post(answers, { ok: true });
    expect(seen("toolu_b")).toBe("question");
  });
  it("bring the limits back after /clear", () => {
    w.accept("question");
    clear();
    w.refusal(answers);
    expect(seen()).toBe("question");
    expect(w.refusal(bash)).not.toBeNull();
  });
  it("are not shown after /clear when every hook has another parent, as with a version manager", () => {
    w.accept("question");
    clear(5001);
    w.hostPid = 5002;
    expect(w.refusal(answers)).toBeNull();
    expect(seen()).toBeUndefined();
    expect(w.refusal(bash)).toBeNull(); // nothing was shown, so nothing is limited
  });
  it("are not shown while the window accepts another task", () => {
    w.accept("question");
    clear();
    expect(w.refusal(tool("task_accept", { task_id: OTHER }))).toBeNull();
    w.refusal(answers);
    expect(seen()).toBeUndefined();
  });
});

describe("what the server reads", () => {
  it("the permission mode at the moment of accepting", () => {
    w.refusal({ ...accept, extra: { permission_mode: "bypassPermissions" } });
    expect(w.read()).toMatchObject({ state: { permission_mode: "bypassPermissions" } });
  });
  it("the permission mode of the window's latest call, not of a subagent's", () => {
    w.accept("task");
    w.refusal({ ...bash, extra: { permission_mode: "acceptEdits" } });
    w.refusal({ ...bash, extra: { permission_mode: "bypassPermissions", agent_id: "a1" } });
    expect(w.read()).toMatchObject({ state: { permission_mode: "acceptEdits" } });
  });
  it.each([undefined, 5, "", "x\ny"])("unknown when it is %j", (permission_mode) => {
    w.refusal({ ...accept, extra: { permission_mode } });
    expect(w.read()).toMatchObject({ state: { permission_mode: "unknown" } });
  });
  it("that the window waits for a person, until the next call or the end of the turn", () => {
    const ask = () => w.run("permission", w.body("PermissionRequest", { tool_name: "Bash", tool_input: { command: "x" } }));
    const waiting = () => {
      const read = w.read();
      return read.status === "ok" && read.state.waiting;
    };
    w.accept("task");
    expect(ask()).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(waiting()).toBe(true);
    expect(w.stateName()).toBe("task");
    w.refusal(bash);
    expect(waiting()).toBe(false);
    ask();
    w.stop();
    expect(waiting()).toBe(false);
  });
  it("nothing when there is no task", () => {
    w.run("permission", w.body("PermissionRequest", { tool_name: "Bash", tool_input: {} }));
    expect(w.stateName()).toBe("none");
  });
});

describe("the end of the session", () => {
  const end = (reason = "prompt_input_exit") => w.run("end", w.body("SessionEnd", { reason }));
  it("deletes a task's file and leaves other windows alone", () => {
    w.accept("task");
    w.session = "session-2";
    w.accept("task", [], OTHER);
    w.session = "session-1";
    expect(end().code).toBe(0);
    expect(w.stateName()).toBe("none");
    w.session = "session-2";
    expect(w.stateName()).toBe("task");
  });
  it("is quiet when there was never a file", () => {
    expect(end("clear")).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(existsSync(w.data)).toBe(false);
  });
  it.each(["prompt_input_exit", "clear", "resume", "logout", "other"])("keeps an open question limited when the session is resumed (%s)", (reason) => {
    w.accept("question");
    expect(end(reason).code).toBe(0);
    expect(w.refusal({ ...bash, extra: { prompt_id: "p9" } })).not.toBeNull();
    expect(w.stateName()).toBe("question");
  });
  it("keeps an unfinished turn after the hand over limited, and drops a finished one", () => {
    w.accept("question");
    w.post(finish, { ok: true });
    end();
    expect(w.stateName()).toBe("closing");
    w.stop({ prompt_id: "p1" });
    end();
    expect(w.stateName()).toBe("none");
  });
  it("lets the server of the resumed window find the file again", () => {
    w.accept("question");
    end();
    w.hostPid = 5151;
    w.refusal(bash);
    expect(w.read()).toMatchObject({ state: { state: "question", host_pid: 5151 } });
  });
});
