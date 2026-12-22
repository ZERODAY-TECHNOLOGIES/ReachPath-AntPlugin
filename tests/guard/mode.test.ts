import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupGuardStates, latestPermissionMode, listGuardStates } from "../../src/guard-state.ts";
import { TASK, Window, tool, type Call } from "./helpers.ts";

let w: Window;
beforeEach(() => {
  w = new Window();
});
afterEach(() => w.close());

const bash = (extra: Record<string, unknown> = {}): Call => ({ tool: "Bash", input: { command: "x" }, extra });
const mode = () => latestPermissionMode(w.data, w.hostPid);
const note = (session = w.session) => join(w.data, "guard", `${session}.mode`);
const prompt = (fields: Record<string, unknown> = {}) => w.run("prompt", w.body("UserPromptSubmit", { prompt: "hello", ...fields }));

describe("the permission mode of a window without a task", () => {
  it("is not known before Claude Code says it", () => {
    expect(mode()).toBe("unknown");
    w.start("startup"); // this event has no permission mode
    expect(mode()).toBe("unknown");
  });
  it("comes from the prompt, which stays as it was", () => {
    expect(prompt({ permission_mode: "acceptEdits" })).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(mode()).toBe("acceptEdits");
  });
  it("comes from a tool call, a permission prompt and the end of the turn", () => {
    expect(w.refusal(bash({ permission_mode: "plan" }))).toBeNull();
    expect(mode()).toBe("plan");
    w.run("permission", w.body("PermissionRequest", { tool_name: "Bash", tool_input: {}, permission_mode: "default" }));
    expect(mode()).toBe("default");
    w.stop({ permission_mode: "acceptEdits" });
    expect(mode()).toBe("acceptEdits");
  });
  it("does not come from a subagent", () => {
    prompt();
    w.refusal(bash({ permission_mode: "bypassPermissions", agent_id: "a1" }));
    w.stop({ permission_mode: "bypassPermissions", agent_id: "a1" });
    expect(mode()).toBe("default");
  });
  it.each([undefined, 5, "", "x\ny"])("is unknown again when it is %j", (permission_mode) => {
    prompt();
    prompt({ permission_mode });
    expect(mode()).toBe("unknown");
  });
  it("is written only when something changed", () => {
    const old = new Date("2026-01-02T03:04:05.000Z");
    prompt();
    const before = readFileSync(note(), "utf8");
    utimesSync(note(), old, old);
    prompt();
    w.refusal(bash());
    w.stop();
    expect(statSync(note()).mtimeMs).toBe(old.getTime());
    expect(readFileSync(note(), "utf8")).toBe(before);
    w.hostPid = 7; // the same conversation, resumed in another process
    prompt();
    expect(latestPermissionMode(w.data, 4242)).toBe("unknown");
    expect(mode()).toBe("default");
  });
  it("holds nothing but the mode, the process and the time", () => {
    prompt({ prompt: "private words" });
    expect(JSON.parse(readFileSync(note(), "utf8"))).toEqual({
      permission_mode: "default", host_pid: 4242, updated_at: expect.stringMatching(/^\d{4}-/),
    });
  });
});

describe("the newest session of the process decides", () => {
  let clock: number;
  const later = () => vi.setSystemTime((clock += 1_000));
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    clock = Date.parse("2026-01-02T03:04:05.000Z");
    later();
    prompt({ permission_mode: "bypassPermissions" });
  });
  afterEach(() => vi.useRealTimers());
  it("after /clear, never with the mode of the old one", () => {
    w.run("end", w.body("SessionEnd", { reason: "clear" }));
    later();
    w.session = "session-2";
    w.start("clear");
    expect(mode()).toBe("unknown");
    later();
    prompt({ permission_mode: "plan" });
    expect(mode()).toBe("plan");
  });
  it("after /clear, even if one of the two hooks did not run", () => {
    later();
    w.session = "session-2";
    w.start("clear");
    expect(mode()).toBe("unknown");
    later();
    w.session = "session-1";
    prompt({ permission_mode: "bypassPermissions" });
    w.run("end", w.body("SessionEnd", { reason: "clear" }));
    expect(existsSync(note("session-1"))).toBe(false);
  });
  it("after /clear, also when an event of the old one comes late", () => {
    w.run("end", w.body("SessionEnd", { reason: "clear" }));
    later();
    w.session = "session-2";
    w.start("clear");
    later();
    prompt({ permission_mode: "plan" });
    later();
    w.session = "session-1";
    w.stop({ permission_mode: "default" });
    w.refusal(bash({ permission_mode: "default" }));
    expect(mode()).toBe("plan");
    expect(existsSync(note("session-1"))).toBe(false);
    later();
    w.start("resume"); // but going back to it counts
    prompt({ permission_mode: "acceptEdits" });
    expect(mode()).toBe("acceptEdits");
  });
  it("after going back to an older conversation", () => {
    later();
    w.session = "session-2";
    w.start("clear");
    later();
    prompt({ permission_mode: "plan" });
    later();
    w.session = "session-1";
    w.start("resume");
    expect(mode()).toBe("unknown");
    later();
    prompt({ permission_mode: "bypassPermissions" });
    expect(mode()).toBe("bypassPermissions");
  });
  it("and two that cannot be told apart in time give no mode", () => {
    w.session = "session-2";
    prompt({ permission_mode: "plan" });
    expect(mode()).toBe("unknown");
  });
  it("and a summary does not start a new one", () => {
    w.start("compact");
    expect(mode()).toBe("bypassPermissions");
  });
  it("and another process does not count", () => {
    expect(latestPermissionMode(w.data, 1111)).toBe("unknown");
    expect(latestPermissionMode(w.data, 0)).toBe("unknown");
    expect(latestPermissionMode(join(w.base, "none"), 4242)).toBe("unknown");
  });
});

describe("the note never touches a limit", () => {
  it("is no task state", () => {
    prompt({ permission_mode: "bypassPermissions" });
    expect(w.read()).toEqual({ status: "none" });
    expect(listGuardStates(w.data)).toEqual([]);
  });
  it("leaves a question limited, whatever it says", () => {
    w.accept("question");
    prompt({ permission_mode: "bypassPermissions" });
    expect(w.refusal(bash({ permission_mode: "bypassPermissions" }))).not.toBeNull();
    writeFileSync(note(), "{");
    expect(w.refusal(bash())).not.toBeNull();
    expect(w.stateName()).toBe("question");
  });
  it("follows the window during a question too", () => {
    w.accept("question");
    w.refusal(bash({ permission_mode: "acceptEdits" }));
    expect(mode()).toBe("acceptEdits");
  });
  it("blocks nothing when it cannot be written", () => {
    mkdirSync(note(), { recursive: true });
    expect(w.refusal(bash())).toBeNull();
    expect(prompt().code).toBe(0);
    expect(w.stop().code).toBe(0);
    expect(w.start("startup").code).toBe(0);
    expect(mode()).toBe("unknown");
  });
  it.each(["{", "[]", "null", '{"permission_mode":5,"host_pid":4242,"updated_at":"x"}', '{"permission_mode":"plan","host_pid":4242,"updated_at":"x"}'])(
    "is unknown when it holds %s, and is written again",
    (text) => {
      mkdirSync(join(w.data, "guard"), { recursive: true });
      writeFileSync(note(), text);
      expect(mode()).toBe("unknown");
      prompt();
      expect(mode()).toBe("default");
    },
  );
  it("is not needed to let a read conversation go on, and neither is the note about it", () => {
    w.prompt("p1");
    mkdirSync(join(w.data, "guard", `${w.session}.seen`), { recursive: true });
    expect(w.refusal(bash())).toBeNull();
    expect(w.refusal(tool("task_accept", { task_id: TASK }))).toBeNull();
  });
});

it("is cleaned up with the session, or after 7 days", () => {
  prompt();
  w.run("end", w.body("SessionEnd", { reason: "other" }));
  expect(existsSync(note())).toBe(false);
  const old = new Date(Date.now() - 8 * 86_400_000);
  w.start("resume");
  prompt();
  for (const name of readdirSync(join(w.data, "guard"))) utimesSync(join(w.data, "guard", name), old, old);
  cleanupGuardStates(w.data);
  expect(readdirSync(join(w.data, "guard"))).toEqual([]);
});
