import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanupGuardStates,
  deleteGuardState,
  findGuardSession,
  guardFile,
  isSessionId,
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
    const { waiting: _w, host_pid: _h, ended_prompt: _e, accept_calls: _a, ...documented } = state();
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

describe("finding this window's file from the server", () => {
  const find = (o: { taskId?: string; envId?: string; ppid?: number }) =>
    findGuardSession(data, {
      ...(o.taskId === undefined ? {} : { taskId: o.taskId }),
      env: o.envId === undefined ? {} : { CLAUDE_CODE_SESSION_ID: o.envId },
      ppid: o.ppid ?? 999,
    });
  it("uses the session id Claude Code gave the server", () => {
    writeGuardState(data, "mine", state());
    writeGuardState(data, "theirs", state({ host_pid: 11 }));
    expect(find({ envId: "mine" })).toEqual({ sessionId: "mine", state: state() });
  });
  it("falls back to the shared parent process after /clear changed the id", () => {
    writeGuardState(data, "fresh", state());
    writeGuardState(data, "theirs", state({ host_pid: 11 }));
    expect(find({ envId: "before-clear", ppid: 10 })?.sessionId).toBe("fresh");
  });
  it("prefers the file that names the task", () => {
    writeGuardState(data, "before", state({ task_id: OTHER }));
    writeGuardState(data, "fresh", state());
    expect(find({ envId: "before", taskId: TASK, ppid: 10 })?.sessionId).toBe("fresh");
  });
  it("does not take another window's file because it names the same task", () => {
    writeGuardState(data, "theirs", state());
    expect(find({ taskId: TASK })).toBeNull();
  });
  it("refuses to guess between two windows", () => {
    writeGuardState(data, "a", state());
    writeGuardState(data, "b", state({ host_pid: 11 }));
    expect(find({ taskId: TASK })).toBeNull();
    expect(find({})).toBeNull();
  });
  it("takes the newest when a process id was reused", () => {
    writeGuardState(data, "dead", state({ updated_at: "2026-01-01T00:00:00.000Z" }));
    writeGuardState(data, "live", state({ updated_at: "2026-01-02T00:00:00.000Z" }));
    expect(find({ ppid: 10 })?.sessionId).toBe("live");
  });
  it("ignores unreadable files", () => {
    raw("mine", "{");
    expect(find({ envId: "mine", ppid: 10 })).toBeNull();
  });
});
