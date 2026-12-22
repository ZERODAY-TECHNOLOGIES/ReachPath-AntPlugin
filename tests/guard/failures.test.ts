import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGuard } from "../../src/guard/run.ts";
import { TASK, Window, tool } from "./helpers.ts";

let w: Window;
beforeEach(() => {
  w = new Window();
});
afterEach(() => w.close());

const MESSAGE = "ReachPath's safety check failed. Run /plugin and disable ReachPath to continue without it.";
const blocked = { code: 2, stdout: "", stderr: MESSAGE };
const pre = (fields: Record<string, unknown>) => w.run("pre", w.body("PreToolUse", { tool_name: "Bash", tool_input: {}, ...fields }));

describe("pre blocks when it cannot decide", () => {
  it.each([
    ["no input", ""],
    ["cut input", '{"session_id":"s"'],
    ["a list", "[]"],
    ["null", "null"],
    ["two objects", "{}{}"],
  ])("%s", (_name, text) => expect(w.run("pre", text)).toEqual(blocked));
  it.each([
    ["session", { session_id: "../../x" }],
    ["missing session", { session_id: undefined }],
    ["event", { hook_event_name: "PostToolUse" }],
    ["tool name", { tool_name: 5 }],
    ["empty tool name", { tool_name: "" }],
    ["tool input", { tool_input: "ls" }],
    ["tool input list", { tool_input: [] }],
    ["missing tool input", { tool_input: undefined }],
    ["folder", { cwd: undefined }],
  ])("a wrong %s", (_name, fields) => expect(pre(fields)).toEqual(blocked));
  it("no data folder", () => {
    expect(runGuard("pre", w.body("PreToolUse", { tool_name: "Bash", tool_input: {} }), {}, 1)).toEqual(blocked);
  });
  it("a data folder that cannot be written, so a question is never accepted without its guard", () => {
    writeFileSync(w.data, "a file");
    expect(w.pre(tool("task_accept", { task_id: TASK }))).toEqual(blocked);
  });
  it("an unknown or missing subcommand, with 1: 2 would also stop a prompt, and onFailure blocks the tool all the same", () => {
    expect(runGuard("pree", "{}", w.env, 1)).toEqual({ ...blocked, code: 1 });
    expect(runGuard(undefined, "{}", w.env, 1)).toEqual({ ...blocked, code: 1 });
  });
});

describe("the other events fail without a word about paths or content", () => {
  it.each(["start", "prompt", "post", "post-failure", "permission", "stop", "end"])("%s", (command) => {
    const outcome = w.run(command, "{ private");
    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr).toBe(`ReachPath guard: ${command} failed.`);
  });
  it("and a failed post leaves the strict state in place", () => {
    const accept = tool("task_accept", { task_id: TASK });
    expect(w.refusal(accept)).toBeNull();
    w.run("post", "{");
    expect(w.stateName()).toBe("accepting");
    expect(w.refusal({ tool: "Bash" })).not.toBeNull();
  });
});

describe("a folder in place of the file", () => {
  it("counts as unreadable", () => {
    mkdirSync(join(w.data, "guard", `${w.session}.json`), { recursive: true });
    expect(w.refusal({ tool: "Bash" })).toMatch(/cannot be read/);
    rmSync(w.data, { recursive: true });
  });
});

it("never says allow, whatever the state", () => {
  for (const state of ["accepting", "question", "task", "closing"] as const) {
    w.put({ state });
    for (const name of ["Bash", "Read", "Glob", "Grep", "ToolSearch"]) {
      expect(w.pre({ tool: name, input: { file_path: join(w.project, "docs", "a.md"), pattern: "*", path: "docs" } }).stdout).not.toMatch(/allow"|"ask"|"defer"/);
    }
  }
});
