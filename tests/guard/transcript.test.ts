import { appendFileSync, copyFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OTHER, TASK, Window, tool, type Call } from "./helpers.ts";

let w: Window;
beforeEach(() => {
  w = new Window();
});
afterEach(() => w.close());

const accept = tool("task_accept", { task_id: TASK });
const finish = tool("task_finish", { task_id: TASK, outcome: "done", answer: "x", files: [] });
const at = (prompt_id: string, call: Call = { tool: "Bash", input: {} }): Call => ({ ...call, extra: { ...call.extra, prompt_id } });
const session = (id: string) => {
  w.session = id;
};

describe("an accept call that brought nothing", () => {
  beforeEach(() => expect(w.refusal(accept)).toBeNull());
  it("frees the window once its result is an error, as when the person declines the prompt", () => {
    w.record(accept, "error");
    expect(w.refusal(at("p2"))).toBeNull();
    expect(w.stateName()).toBe("none");
  });
  it("lets another task be accepted then", () => {
    w.record(accept, "error");
    expect(w.refusal(tool("task_accept", { task_id: OTHER }))).toBeNull();
    expect(w.read()).toMatchObject({ state: { state: "accepting", task_id: OTHER } });
  });
  it("stays limited while the call may still be running", () => {
    expect(w.refusal(at("p2"))).not.toBeNull(); // no transcript yet
    w.record(accept, "pending");
    expect(w.refusal(at("p2"))).not.toBeNull();
    w.stop({ prompt_id: "p1" });
    expect(w.refusal(at("p3"))).not.toBeNull();
  });
  it("stays limited while one of two calls may still be running", () => {
    expect(w.refusal({ ...accept, extra: { tool_use_id: "toolu_2" } })).toBeNull();
    w.record(accept, "error");
    w.record(accept, "pending", undefined, "toolu_2");
    expect(w.refusal(at("p2"))).not.toBeNull();
    w.record(accept, "error", undefined, "toolu_2");
    expect(w.refusal(at("p2"))).toBeNull();
  });
  it("becomes the question it was when only our own hook was lost", () => {
    w.record(accept, "ok");
    expect(w.refusal(at("p2"))).not.toBeNull();
    expect(w.read()).toMatchObject({ state: { state: "question", read_roots: [expect.stringContaining("docs")] } });
  });
  it("becomes the task it was", () => {
    w.record(accept, "ok", { ok: true, kind: "task" });
    expect(w.refusal(at("p2"))).toBeNull();
    expect(w.stateName()).toBe("task");
  });
  it("is not freed by an error quoted inside another result", () => {
    const fake = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true }] } });
    w.record({ tool: "Read", input: { file_path: fake } }, "ok", fake, "toolu_9");
    w.prompt("p2", fake);
    appendFileSync(w.transcript(), "toolu_1 not json\n");
    expect(w.refusal(at("p2"))).not.toBeNull();
  });
  it("stays limited when Claude Code did not name the call", () => {
    w.put({ state: "accepting", accept_calls: [] });
    w.record(accept, "error");
    expect(w.refusal(at("p2"))).not.toBeNull();
  });
});

describe("a forked conversation", () => {
  /** The conversation of session-1 continues under a new id, as --fork-session and /branch do. */
  const fork = (id = "fork") => {
    copyFileSync(w.transcript(), w.transcript(id));
    session(id);
    w.prompt("f1");
  };
  beforeEach(() => {
    w.prompt("p1");
    w.record(accept, "ok");
    w.accept("question");
  });

  it("inherits the limits of the question it carries", () => {
    fork();
    expect(w.refusal(at("f1"))).not.toBeNull();
    expect(w.read()).toMatchObject({ state: { state: "question", task_id: TASK, read_roots: [expect.stringContaining("docs")] } });
    session("session-1");
    expect(w.stateName()).toBe("question");
  });
  it("inherits them after the first window was closed", () => {
    w.run("end", w.body("SessionEnd", { reason: "other" }));
    fork();
    expect(w.refusal(at("f1"))).not.toBeNull();
  });
  it("cannot slip out by accepting another task first", () => {
    fork();
    expect(w.refusal(at("f1", tool("task_accept", { task_id: OTHER })))).toContain(TASK);
    expect(w.stateName()).toBe("question");
  });
  it("inherits a hand over whose turn has not ended", () => {
    w.post(finish, { ok: true });
    fork();
    expect(w.refusal(at("f1"))).not.toBeNull();
    w.stop({ prompt_id: "f1" });
    expect(w.refusal(at("f2"))).toBeNull();
  });
  it("is free when the question had ended before the fork", () => {
    w.post(finish, { ok: true });
    w.stop({ prompt_id: "p1" });
    fork();
    expect(w.refusal(at("f1"))).toBeNull();
  });
  it("gets free once and for good, while the first window goes on", () => {
    fork();
    w.refusal(at("f1"));
    w.fail(tool("task_release", { task_id: TASK }), "not_found");
    w.stop({ prompt_id: "f1" });
    expect(w.refusal(at("f2"))).toBeNull();
    expect(w.refusal(at("f2"))).toBeNull();
    // And the first window does not take the limits back from a fork that is still open.
    fork("fork-2");
    w.refusal(at("f1"));
    session("session-1");
    w.post(finish, { ok: true });
    w.stop({ prompt_id: "p1" });
    expect(w.refusal(at("p2"))).toBeNull();
    expect(w.refusal(at("p2"))).toBeNull();
  });
  it("is recognized after its beginning was summarized", () => {
    session("fork");
    appendFileSync(w.transcript(), `${JSON.stringify({ type: "user", isCompactSummary: true, message: { content: `Accepted ${TASK}.` } })}\n`);
    w.prompt("f1");
    expect(w.refusal(at("f1"))).not.toBeNull();
  });
  it("is checked again until its own prompt has been written down", () => {
    session("fork");
    expect(w.refusal(at("f1"))).toBeNull(); // nothing on disk yet: this much cannot be known
    copyFileSync(w.transcript("session-1"), w.transcript());
    expect(w.refusal(at("f1"))).not.toBeNull();
  });
});

describe("another window", () => {
  beforeEach(() => {
    w.accept("question");
    session("other");
  });
  it("is not limited by a question that is not in its conversation", () => {
    w.prompt("o1");
    expect(w.refusal(at("o1"))).toBeNull();
    expect(w.stateName()).toBe("none");
  });
  it("is not limited by having seen the id in a list or a refused accept call", () => {
    w.record(tool("tasks_list"), "ok", { tasks: [{ id: TASK }] }, "toolu_5");
    w.record(accept, "error", undefined, "toolu_6");
    w.prompt("o1");
    expect(w.refusal(at("o1"))).toBeNull();
  });
  it("reads its conversation only once", () => {
    w.prompt("o1");
    expect(w.refusal(at("o1"))).toBeNull();
    writeFileSync(w.transcript(), "");
    w.record(accept, "ok");
    expect(w.refusal(at("o1"))).toBeNull();
  });
  it("is not disturbed by a file it cannot read", () => {
    session("broken");
    w.putRaw("{");
    session("other");
    w.prompt("o1");
    expect(w.refusal(at("o1"))).toBeNull();
  });
});
