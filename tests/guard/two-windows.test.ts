// One conversation open in two terminals: the same session id and state file, two Claude Code processes.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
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

/** Both windows had the conversation open, and searched, before the first one accepted the question. */
const openTwiceBefore = () => {
  inWindow(FIRST, "p0");
  w.start("startup");
  inWindow(SECOND, "s0");
  w.start("resume");
  w.prompt("s0");
  expect(isFree()).toBe(true);
  inWindow(FIRST, "p1");
  w.accept("question");
  w.prompt("p1");
  w.record(accept, "ok");
  inWindow(SECOND, "s1");
};

/** What /clear does in the window that is current: its conversation ends and a new one begins. */
const clear = (session: string) => {
  w.run("end", w.body("SessionEnd", { reason: "clear" }));
  w.session = session;
  w.start("clear");
};

it("keeps the first window limited when the second one is refused a tool, clears and gives the question back", () => {
  openTwiceBefore();
  expect(isFree()).toBe(false);
  clear("cleared");
  giveBack();
  w.session = "session-1";
  inWindow(FIRST, "p1");
  expect(isFree()).toBe(false);
  w.fail(finish, "task_taken");
  w.stop();
  inWindow(FIRST, "p2");
  expect(isFree()).toBe(true);
  expect(w.stateName()).toBe("none");
});

it("does not count a window in the turn of the question once a later turn without tools has ended there", () => {
  openTwice();
  giveBack();
  w.stop();
  inWindow(SECOND, "s2");
  w.stop();
  inWindow(FIRST, "p1");
  w.stop();
  inWindow(FIRST, "p2");
  expect(w.refusal(tool("task_accept", { task_id: OTHER }))).toBeNull();
});

it("lets both windows accept a task again after each one's next turn", () => {
  openTwice();
  giveBack();
  w.stop();
  inWindow(FIRST, "p1");
  w.stop();
  for (const turn of [2, 3]) {
    for (const [pid, prompt] of [[SECOND, `s${turn}`], [FIRST, `p${turn}`]] as const) {
      inWindow(pid, prompt);
      expect(isFree()).toBe(true);
      w.stop();
    }
  }
  for (const [pid, prompt] of [[SECOND, "s4"], [FIRST, "p4"]] as const) {
    inWindow(pid, prompt);
    const other = tool("task_accept", { task_id: OTHER });
    expect(w.refusal(other)).toBeNull();
    w.fail(other, "not_found");
  }
});

it.each([7, 11, 1234])("frees a window with its own next prompt and not before, whatever the two do (%i)", (start) => {
  let seed = start;
  const pick = <T>(items: readonly T[]): T => items[Math.floor((seed = (seed * 1103515245 + 12345) % 2147483648) / 65536) % items.length] as T;
  const other = tool("task_accept", { task_id: OTHER });
  w.historyWaitMs = 1;
  const seen = { freed: 0, held: 0, cleared: 0, accepted: 0, refused: 0 };
  for (let run = 0; run < 60; run += 1) {
    const shared = `run-${run}`;
    rmSync(w.data, { recursive: true, force: true }); // a question left open by an earlier run would count
    w.session = shared;
    /** `limited`: in the turn that holds the question. `stopped`: that turn was seen to end. `sure`: nothing may limit it.
     * `seen`: the guard had an event from it since. `unnamed`: its turn already had a Stop without a prompt id; a second one ends a later turn. */
    const first = { name: "first", pid: FIRST, turn: 1, session: shared, limited: true, stopped: false, sure: false, seen: false, unnamed: false };
    const second = { ...first, name: "second", pid: SECOND };
    const windows = [first, second];
    pick([openTwice, openTwiceBefore])();
    expect(isFree()).toBe(false); // from here on the guard knows the second window
    const enter = (one: typeof first) => {
      inWindow(one.pid, `${one.name}-${one.turn}`);
      w.session = one.session;
    };
    const here = () => windows.filter((one) => one.session === shared);
    let handed = false;
    const log: string[] = [];
    for (let step = 0; step < 20; step += 1) {
      const one = pick(windows);
      enter(one);
      const isHere = one.session === shared;
      const action = pick(["call", "stop", "stop", "next", "next", "prompt", "release", "finish", "again", "other", "other", "clear", "clear and release", "reopen"]);
      log.push(`${one.name} ${action}`);
      const context = log.join(", ");
      if (action === "stop" || action === "next") {
        const prompt_id = action === "next" || one.unnamed ? w.prompt_id : pick([w.prompt_id, undefined]);
        one.unnamed ||= prompt_id === undefined;
        w.stop({ prompt_id });
        if (handed && one.limited) one.stopped = prompt_id !== undefined;
        // It may be the turn of the question again, so either answer is right.
        if (prompt_id === undefined && isHere) one.sure = false;
        else if (one.sure) one.seen = true;
      }
      if (action === "next" || action === "prompt") {
        one.turn += 1;
        one.unnamed = false;
        if (handed && isHere) {
          one.sure ||= one.stopped;
          one.limited = false;
        }
      } else if ((action === "release" || action === "finish") && isHere) {
        const call = action === "release" ? release : finish;
        if (w.refusal(call) === null) w.post(call, { ok: true });
        handed = true;
      } else if (action === "again" && isHere && !handed) w.accept("question");
      else if (action === "other") {
        const isAccepted = w.refusal(other) === null;
        if (isHere && here().some(({ limited }) => limited)) expect(isAccepted, context).toBe(false);
        if (!isHere || here().every((each) => each === one ? each.sure : each.sure && each.seen)) expect(isAccepted, context).toBe(true);
        seen[isAccepted ? "accepted" : "refused"] += 1;
        if (isAccepted) w.fail(other, "not_found");
      } else if (action.startsWith("clear") && isHere) {
        one.session = `${shared}-${step}`;
        clear(one.session);
        Object.assign(one, { limited: false, sure: true, unnamed: false });
        if (action === "clear and release") w.post(release, { ok: true });
        seen.cleared += 1;
      } else if (action === "reopen") {
        w.run("end", w.body("SessionEnd", { reason: "other" }));
        one.session = shared;
        one.turn += 1;
        enter(one);
        w.start("resume");
        Object.assign(one, { limited: !handed, stopped: false, sure: false, seen: false, unnamed: false });
      }
      for (const each of windows) {
        if (pick([true, false])) continue;
        enter(each);
        const isIt = isFree();
        if (each.limited) expect(isIt, `${context}: ${each.name}`).toBe(false);
        if (each.sure) expect(isIt, `${context}: ${each.name}`).toBe(true);
        if (each.sure) each.seen = true;
        if (isIt) seen.freed += 1;
        else seen.held += 1;
      }
    }
  }
  for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(20);
}, 60_000);
