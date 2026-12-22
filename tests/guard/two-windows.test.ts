// One conversation open in two terminals: the same session id and state file, two Claude Code processes.
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OTHER, TASK, Window, tool, type Call } from "./helpers.ts";

let w: Window;
const accept = tool("task_accept", { task_id: TASK });
const finish = tool("task_finish", { task_id: TASK, outcome: "done", answer: "x", files: [] });
const release = tool("task_release", { task_id: TASK });
const bash: Call = { tool: "Bash", input: { command: "touch x" } };
// Both must be running, as the guard looks whether the other window still is.
const FIRST = process.pid;
const SECOND = process.ppid;

/** What follows happens in this window, during this prompt. */
const inWindow = (pid: number, prompt: string) => {
  w.hostPid = pid;
  w.prompt_id = prompt;
};
const giveBack = () => {
  expect(w.refusal(release)).toBeNull();
  w.post(release, { ok: true });
  w.prompt(w.prompt_id as string);
  w.record(release, "ok", { ok: true }, "toolu_2");
};
/** The first window is in the middle of p1; the person opens its conversation in a second one. */
const openTwice = () => {
  inWindow(FIRST, "p1");
  w.start("startup");
  w.accept("question");
  w.prompt("p1");
  w.record(accept, "ok");
  inWindow(SECOND, "s1");
  w.start("resume");
};
const isFree = () => w.refusal(bash) === null;

beforeEach(() => {
  w = new Window();
});
afterEach(() => w.close());

describe("a question given back from a second window on the same conversation", () => {
  beforeEach(() => {
    openTwice();
    giveBack();
  });
  it("does not free the first one in the middle of its turn, before or after the second one stops", () => {
    inWindow(FIRST, "p1");
    expect(isFree()).toBe(false);
    inWindow(SECOND, "s1");
    w.stop();
    inWindow(FIRST, "p1");
    expect(isFree()).toBe(false);
  });
  it.each(["goes on", "closes"])("nor when the second one %s", (what) => {
    w.stop();
    if (what === "closes") w.run("end", w.body("SessionEnd", { reason: "other" }));
    else {
      inWindow(SECOND, "s2");
      expect(isFree()).toBe(true);
      expect(isFree()).toBe(true);
    }
    inWindow(FIRST, "p1");
    expect(isFree()).toBe(false);
    expect(isFree()).toBe(false);
  });
  it("frees each window with its own next prompt, and then forgets the question", () => {
    w.stop();
    inWindow(FIRST, "p1");
    expect(isFree()).toBe(false);
    w.stop();
    expect(isFree()).toBe(false); // a Stop hook can send it back to work
    inWindow(SECOND, "s2");
    expect(isFree()).toBe(true);
    inWindow(FIRST, "p2");
    expect(isFree()).toBe(true);
    expect(w.stateName()).toBe("none");
  });
  it("nor when the second one stops twice without saying its prompt", () => {
    for (let i = 0; i < 2; i += 1) w.stop({ prompt_id: undefined });
    inWindow(FIRST, "p1");
    expect(isFree()).toBe(false);
  });
  it("does not wait for a first window that was closed", () => {
    w.stop();
    inWindow(FIRST, "p1");
    w.run("end", w.body("SessionEnd", { reason: "other" }));
    inWindow(SECOND, "s2");
    expect(isFree()).toBe(true);
    expect(w.stateName()).toBe("none");
  });
  it("takes no other task while the first window is at work, which could free it", () => {
    w.stop();
    inWindow(SECOND, "s2");
    expect(w.refusal(tool("task_accept", { task_id: OTHER }))).toMatch(/another window/);
    inWindow(FIRST, "p1");
    expect(isFree()).toBe(false);
    w.stop();
    inWindow(FIRST, "p2");
    expect(isFree()).toBe(true);
    inWindow(SECOND, "s2");
    expect(w.refusal(tool("task_accept", { task_id: OTHER }))).toBeNull();
  });
});

it("does not wait for a first window that was killed", () => {
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  inWindow(gone, "p1");
  w.accept("question");
  inWindow(SECOND, "s1");
  w.start("resume");
  giveBack();
  w.stop();
  inWindow(SECOND, "s2");
  expect(isFree()).toBe(true);
  expect(w.stateName()).toBe("none");
});

it("takes a new process for the same window when no other one is running", () => {
  const gone = () => spawnSync(process.execPath, ["-e", ""]).pid;
  inWindow(gone(), "p1");
  w.accept("question");
  inWindow(gone(), "p1");
  w.post(finish, { ok: true });
  inWindow(gone(), "p1");
  w.stop();
  inWindow(gone(), "p1");
  expect(isFree()).toBe(false);
  inWindow(gone(), "p2");
  expect(isFree()).toBe(true);
  expect(w.stateName()).toBe("none");
});

it("keeps the second window limited when the first one hands the question over, even before its first call", () => {
  openTwice();
  inWindow(FIRST, "p1");
  w.post(finish, { ok: true });
  w.stop();
  inWindow(FIRST, "p2");
  expect(isFree()).toBe(true);
  inWindow(SECOND, "s1");
  expect(isFree()).toBe(false);
});

it("keeps the first window limited when the second one accepts the same question again", () => {
  openTwice();
  w.accept("question");
  giveBack();
  w.stop();
  inWindow(SECOND, "s2");
  expect(isFree()).toBe(true);
  inWindow(FIRST, "p1");
  expect(isFree()).toBe(false);
});

describe("the second window clears and gives the question back from its new conversation", () => {
  beforeEach(() => {
    openTwice();
    expect(isFree()).toBe(false);
    w.run("end", w.body("SessionEnd", { reason: "clear" }));
    w.session = "cleared";
    w.start("clear");
    giveBack();
    w.session = "session-1";
  });
  it("keeps the first one limited", () => {
    inWindow(FIRST, "p1");
    expect(isFree()).toBe(false);
  });
  it("keeps the limits of the question for whoever opens that conversation again", () => {
    w.start("resume");
    inWindow(SECOND, "s3");
    w.prompt("s3");
    expect(isFree()).toBe(false);
    expect(w.stateName()).toBe("question");
    inWindow(FIRST, "p1");
    expect(isFree()).toBe(false);
  });
});

it("never frees a window before its own next prompt, whatever the two do", () => {
  let seed = 7;
  const pick = <T>(items: readonly T[]): T => items[(seed = (seed * 1103515245 + 12345) % 2147483648) % items.length] as T;
  let freed = 0;
  let held = 0;
  for (let run = 0; run < 150; run += 1) {
    w.session = `run-${run}`;
    const windows = [{ pid: FIRST, turn: 1, limited: true }, { pid: SECOND, turn: 1, limited: true }];
    const enter = (one: (typeof windows)[number]) => inWindow(one.pid, `${one.pid}-${one.turn}`);
    openTwice();
    windows.forEach((one) => Object.assign(one, { turn: one.pid === FIRST ? 0 : 1 }));
    let handed = false;
    const log: string[] = [];
    for (let step = 0; step < 14; step += 1) {
      const one = pick(windows);
      enter(one);
      const action = pick(["call", "call", "stop", "stop", "prompt", "release", "finish", "accept", "reopen"]);
      log.push(`${one.pid === FIRST ? "first" : "second"} ${action}`);
      if (action === "stop") w.stop({ prompt_id: pick([w.prompt_id, w.prompt_id, undefined]) });
      else if (action === "prompt") {
        one.turn += 1;
        if (handed) one.limited = false;
      } else if (action === "reopen") {
        w.run("end", w.body("SessionEnd", { reason: "other" }));
        w.start("resume");
        one.turn += 1;
        if (handed) one.limited = false;
      } else if (action === "release" || action === "finish") {
        const call = action === "release" ? release : finish;
        if (w.refusal(call) === null) w.post(call, { ok: true });
        handed = true;
      } else if (action === "accept" && !handed) w.accept("question");
      for (const each of windows) {
        enter(each);
        if (!each.limited) freed += isFree() ? 1 : 0;
        else {
          held += 1;
          expect(isFree(), `${log.join(", ")}: ${each.pid === FIRST ? "first" : "second"}`).toBe(false);
        }
      }
    }
  }
  expect(held).toBeGreaterThan(500);
  expect(freed).toBeGreaterThan(200);
}, 30_000);
