import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanupGuardStates,
  deleteGuardState,
  dropOtherSessions,
  findAcceptCall,
  findAnswersCall,
  findGuardSession,
  listLeftBehind,
  guardFile,
  isSessionId,
  readHistory,
  updateHistory,
  readGuardState,
  updateGuardState,
  writeGuardState,
  type GuardState,
} from "../../src/guard-state.ts";

let data: string;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "guard state "));
});
afterEach(() => rmSync(data, { recursive: true, force: true }));

const TASK = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const state = (over: Partial<GuardState> = {}): GuardState => ({
  v: 1,
  state: "question",
  task_id: TASK,
  read_roots: ["/work/demo/docs"],
  permission_mode: "default",
  updated_at: "2026-01-02T03:04:05.000Z",
  waiting: false,
  host_pid: 10,
  ended_prompt: "",
  accept_calls: [],
  answer_calls: [],
  host_left: false,
  others: {},
  ...over,
});
const raw = (id: string, text: string) => {
  mkdirSync(join(data, "guard"), { recursive: true });
  writeFileSync(join(data, "guard", `${id}.json`), text);
};

describe("session id", () => {
  it.each(["abc123", "A-b-9", "a".repeat(64)])("accepts %s", (id) => expect(isSessionId(id)).toBe(true));
  it.each(["", "a".repeat(65), "../x", "a/b", "a\\b", "a.b", "a\n", "a\0", "é", 5, null, undefined])(
    "refuses %j",
    (id) => expect(isSessionId(id)).toBe(false),
  );
  it("never builds a path from an invalid id", () => {
    expect(() => guardFile(data, "../../x")).toThrow();
  });
});

describe("read, write, delete", () => {
  it("reports a missing file as none", () => {
    expect(readGuardState(data, "s1")).toEqual({ status: "none" });
  });
  it("round trips and leaves no temporary file", () => {
    writeGuardState(data, "s1", state());
    expect(readGuardState(data, "s1")).toEqual({ status: "ok", state: state() });
    expect(readdirSync(join(data, "guard"))).toEqual(["s1.json"]);
  });
  it.skipIf(process.platform === "win32")("is private to the user", () => {
    writeGuardState(data, "s1", state());
    expect(statSync(guardFile(data, "s1")).mode & 0o077).toBe(0);
    expect(statSync(join(data, "guard")).mode & 0o077).toBe(0);
  });
  it("replaces and deletes, and deleting twice is fine", () => {
    writeGuardState(data, "s1", state());
    writeGuardState(data, "s1", state({ state: "closing" }));
    expect(readGuardState(data, "s1")).toMatchObject({ state: { state: "closing" } });
    deleteGuardState(data, "s1");
    deleteGuardState(data, "s1");
    expect(readGuardState(data, "s1")).toEqual({ status: "none" });
  });
  it("accepts the documented shape without the added fields", () => {
    const { waiting: _w, host_pid: _h, ended_prompt: _e, accept_calls: _a, answer_calls: _b, host_left: _l, others: _o, ...documented } = state();
    raw("s1", JSON.stringify(documented));
    expect(readGuardState(data, "s1")).toEqual({ status: "ok", state: state({ host_pid: 0 }) });
  });
  it.each([
    ["empty", ""],
    ["cut", '{"v":1,"state":"ques'],
    ["not an object", "[]"],
    ["null", "null"],
    ["unknown state", JSON.stringify({ ...state(), state: "open" })],
    ["inherited name as state", JSON.stringify({ ...state(), state: "constructor" })],
    ["no task", JSON.stringify({ ...state(), task_id: undefined })],
    ["roots not a list", JSON.stringify({ ...state(), read_roots: "/" })],
    ["roots not text", JSON.stringify({ ...state(), read_roots: [1] })],
    ["bad mode", JSON.stringify({ ...state(), permission_mode: 1 })],
  ])("reports %s as corrupt", (_name, text) => {
    raw("s1", text);
    expect(readGuardState(data, "s1")).toEqual({ status: "unreadable", reason: "corrupt" });
  });
  it.each([2, 0, "1", null])("reports version %j as unknown", (v) => {
    raw("s1", JSON.stringify({ ...state(), v }));
    expect(readGuardState(data, "s1")).toEqual({ status: "unreadable", reason: "version" });
  });
  it("reports a folder in place of the file as unreadable", () => {
    mkdirSync(join(data, "guard", "s1.json"), { recursive: true });
    expect(readGuardState(data, "s1")).toEqual({ status: "unreadable", reason: "io" });
  });
});

describe("update", () => {
  it("writes, keeps or deletes by what the callback returns", () => {
    updateGuardState(data, "s1", (r) => {
      expect(r).toEqual({ status: "none" });
      return state();
    });
    updateGuardState(data, "s1", () => undefined);
    expect(readGuardState(data, "s1").status).toBe("ok");
    updateGuardState(data, "s1", () => null);
    expect(readGuardState(data, "s1").status).toBe("none");
    expect(readdirSync(join(data, "guard"))).toEqual([]);
  });
  it("releases the lock when the callback throws", () => {
    expect(() =>
      updateGuardState(data, "s1", () => {
        throw new Error("x");
      }),
    ).toThrow("x");
    updateGuardState(data, "s1", () => state());
    expect(readGuardState(data, "s1").status).toBe("ok");
  });
  it("gives up on a held lock, and takes over an abandoned one", () => {
    mkdirSync(join(data, "guard"), { recursive: true });
    const lock = join(data, "guard", "s1.lock");
    writeFileSync(lock, "");
    expect(() => updateGuardState(data, "s1", () => state(), { waitMs: 60 })).toThrow(/busy/);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    updateGuardState(data, "s1", () => state(), { waitMs: 60 });
    expect(readGuardState(data, "s1").status).toBe("ok");
    expect(existsSync(lock)).toBe(false);
  });
});

describe("cleanup", () => {
  const age = (name: string, days: number) => {
    const t = new Date(Date.now() - days * 86_400_000);
    utimesSync(join(data, "guard", name), t, t);
  };
  it("removes what is older than 7 days and limits nothing", () => {
    writeGuardState(data, "old", state({ state: "task" }));
    writeGuardState(data, "new", state({ state: "task" }));
    writeFileSync(join(data, "guard", "s9.json.ab12.tmp"), "");
    writeFileSync(join(data, "guard", "s9.lock"), "");
    writeFileSync(join(data, "guard", "s9.seen"), "");
    for (const name of ["old.json", "s9.json.ab12.tmp", "s9.lock", "s9.seen"]) age(name, 7.1);
    age("new.json", 6.9);
    expect(cleanupGuardStates(data)).toBe(4);
    expect(readdirSync(join(data, "guard"))).toEqual(["new.json"]);
  });
  it("keeps which questions a session settled for 90 days, and longer while any file names one of them", () => {
    writeGuardState(data, "a", state());
    updateHistory(data, "named", { tasks: [TASK] });
    updateHistory(data, "recent", { tasks: [OTHER] });
    updateHistory(data, "old", { tasks: [OTHER] });
    updateHistory(data, "none", { checked: true });
    age("named.seen", 400);
    age("recent.seen", 89);
    age("old.seen", 91);
    age("none.seen", 8);
    expect(cleanupGuardStates(data)).toBe(2);
    expect(readHistory(data, "named").tasks).toEqual([TASK]);
    expect(readdirSync(join(data, "guard")).sort()).toEqual(["a.json", "named.seen", "recent.seen"]);
  });
  it.each(["question", "accepting", "closing"] as const)("never frees %s by age alone", (name) => {
    writeGuardState(data, "s1", state({ state: name }));
    age("s1.json", 400);
    expect(cleanupGuardStates(data)).toBe(0);
    expect(readGuardState(data, "s1").status).toBe("ok");
  });
  it("keeps what it cannot read, which may be an open question", () => {
    raw("bad", "{");
    age("bad.json", 400);
    expect(cleanupGuardStates(data)).toBe(0);
  });
  it("does nothing without a guard folder", () => expect(cleanupGuardStates(data)).toBe(0));
});

describe("the accept call the server is answering", () => {
  const now = Date.parse("2026-01-02T03:05:00.000Z");
  const find = (o: { toolUseId?: string; envId?: string; ppid?: number; taskId?: string; now?: number } = {}) =>
    findAcceptCall(data, {
      taskId: o.taskId ?? TASK,
      ...(o.toolUseId === undefined ? {} : { toolUseId: o.toolUseId }),
      env: o.envId === undefined ? {} : { CLAUDE_CODE_SESSION_ID: o.envId },
      ppid: o.ppid ?? 10,
      now: o.now ?? now,
    });
  const open = (over: Partial<GuardState> = {}) => state({ state: "accepting", accept_calls: ["toolu_1"], ...over });

  it("is found by its id, whatever the session is called now", () => {
    writeGuardState(data, "old", state({ permission_mode: "default" }));
    writeGuardState(data, "current", open({ permission_mode: "bypassPermissions" }));
    expect(find({ toolUseId: "toolu_1", envId: "old", ppid: 999 })).toEqual({
      sessionId: "current",
      state: open({ permission_mode: "bypassPermissions" }),
    });
  });
  it("is not there when no hook announced it, even next to an open file of the same task", () => {
    writeGuardState(data, "old", state());
    writeGuardState(data, "older", open({ accept_calls: ["toolu_0"] }));
    expect(find({ toolUseId: "toolu_1", envId: "old" })).toBeNull();
    expect(find({ toolUseId: "" })).toBeNull();
  });
  it("is not there for another task", () => {
    writeGuardState(data, "current", open());
    expect(find({ toolUseId: "toolu_1", taskId: OTHER })).toBeNull();
  });
  it("without an id, is the newest one of this process still waiting for its answer", () => {
    writeGuardState(data, "done", state({ updated_at: "2026-01-02T03:04:59.000Z" }));
    writeGuardState(data, "before", open({ updated_at: "2026-01-02T03:04:00.000Z" }));
    writeGuardState(data, "current", open({ updated_at: "2026-01-02T03:04:30.000Z" }));
    writeGuardState(data, "theirs", open({ host_pid: 11, updated_at: "2026-01-02T03:04:50.000Z" }));
    expect(find({ envId: "before" })?.sessionId).toBe("current");
    expect(find({ ppid: 999 })).toBeNull();
    expect(find({ ppid: 999, envId: "before" })?.sessionId).toBe("before");
  });
  it("without an id, is not one from long ago", () => {
    writeGuardState(data, "current", open());
    expect(find({ now: now + 11 * 60_000 })).toBeNull();
  });
  it("is not in a file that cannot be read", () => {
    raw("current", "{");
    expect(find({ envId: "current" })).toBeNull();
  });
});

describe("the task_answers call the server is answering", () => {
  const now = Date.parse("2026-01-02T03:05:00.000Z");
  const find = (toolUseId?: string, ppid = 10, taskId = TASK) => findAnswersCall(data, { taskId, toolUseId, env: {}, ppid, now });
  it("is found by its id, in whatever process the hook ran", () => {
    writeGuardState(data, "old", state());
    writeGuardState(data, "current", state({ answer_calls: ["toolu_a", "toolu_b"], host_pid: 77 }));
    expect(find("toolu_b", 999)?.sessionId).toBe("current");
  });
  it("is not there without a hook that let it through, whatever else is noted about the task", () => {
    writeGuardState(data, "old", state({ accept_calls: ["toolu_a"] }));
    expect(find("toolu_a")).toBeNull();
    expect(find()).toBeNull();
    writeGuardState(data, "old", state({ answer_calls: ["toolu_a"] }));
    expect(find("toolu_a", 10, OTHER)).toBeNull();
    expect(find("")).toBeNull();
  });
  it("does not count once the question is handed over", () => {
    writeGuardState(data, "current", state({ state: "closing", answer_calls: ["toolu_a"] }));
    expect(find("toolu_a")).toBeNull();
  });
  it("without an id, is a recent one of this process", () => {
    writeGuardState(data, "current", state({ answer_calls: ["toolu_a"], updated_at: "2026-01-02T03:04:30.000Z" }));
    expect(find()?.sessionId).toBe("current");
    expect(find(undefined, 999)).toBeNull();
  });
});

describe("what the guard last wrote about a task in this window", () => {
  const find = (o: { ppid?: number; envId?: string; taskId?: string } = {}) =>
    findGuardSession(data, { taskId: o.taskId ?? TASK, ppid: o.ppid ?? 10, env: { CLAUDE_CODE_SESSION_ID: o.envId } });
  it("is in the newest file of this process, whatever id the server was started with", () => {
    expect(find()).toBeNull();
    writeGuardState(data, "old", state({ waiting: true, updated_at: "2026-01-01T00:00:00.000Z" }));
    expect(find()?.sessionId).toBe("old");
    writeGuardState(data, "current", state({ updated_at: "2026-01-02T00:00:00.000Z" }));
    expect(find({ envId: "old" })).toEqual({ sessionId: "current", state: state({ updated_at: "2026-01-02T00:00:00.000Z" }) });
    expect(find({ taskId: OTHER })).toBeNull();
  });
  it("is never in another window's file", () => {
    writeGuardState(data, "theirs", state({ waiting: true }));
    expect(find({ ppid: 999 })).toBeNull();
    expect(find({ ppid: 999, envId: "theirs" })?.sessionId).toBe("theirs");
  });
});

describe("dropping a task's files", () => {
  it("takes only other sessions of the same process and task", () => {
    writeGuardState(data, "current", state());
    writeGuardState(data, "old", state());
    writeGuardState(data, "else", state({ task_id: OTHER }));
    writeGuardState(data, "theirs", state({ host_pid: 11 }));
    dropOtherSessions(data, { taskId: TASK, keepSession: "current", hostPid: 10 });
    expect(readdirSync(join(data, "guard")).sort()).toEqual(["current.json", "else.json", "old.seen", "theirs.json"]);
    expect(readHistory(data, "old").left).toEqual([TASK]);
    expect(listLeftBehind(data)).toEqual(["old"]);
  });
  it("takes nothing when the process is not known", () => {
    writeGuardState(data, "old", state({ host_pid: 0 }));
    dropOtherSessions(data, { taskId: TASK, keepSession: "current", hostPid: 0 });
    expect(readGuardState(data, "old").status).toBe("ok");
  });
});
