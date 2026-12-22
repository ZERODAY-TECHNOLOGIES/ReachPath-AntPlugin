import { appendFileSync, copyFileSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupGuardStates } from "../../src/guard-state.ts";
import { OTHER, TASK, Window, tool, type Call } from "./helpers.ts";

let w: Window;
beforeEach(() => {
  w = new Window();
});
afterEach(() => w.close());

const accept = tool("task_accept", { task_id: TASK });
const finish = tool("task_finish", { task_id: TASK, outcome: "done", answer: "x", files: [] });
const at = (prompt_id: string, call: Call = { tool: "Bash", input: { command: "x" } }): Call => ({ ...call, extra: { ...call.extra, prompt_id } });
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
  const announced = { ok: true, id: TASK, kind: "question", text: "t", read_roots: ["docs"] };
  /** The conversation of session-1 continues under a new id, as --fork-session and /branch do. */
  const fork = (id = "fork") => {
    copyFileSync(w.transcript("session-1"), w.transcript(id));
    session(id);
    w.start("fork");
    w.prompt("f1");
  };
  beforeEach(() => {
    w.prompt("p1");
    w.record(accept, "ok", announced);
    w.accept("question");
  });

  it("inherits the limits of the question it carries", () => {
    fork();
    expect(w.refusal(at("f1"))).not.toBeNull();
    expect(w.read()).toMatchObject({ state: { state: "question", task_id: TASK, read_roots: [expect.stringContaining("docs")] } });
    session("session-1");
    expect(w.stateName()).toBe("question");
  });
  it("inherits them although the first window finished before the fork made a call", () => {
    fork();
    session("session-1");
    w.post(finish, { ok: true });
    w.nextPrompt("p2");
    expect(w.refusal(at("p2"))).toBeNull();
    session("fork");
    expect(w.refusal(at("f1"))).not.toBeNull();
    expect(w.read()).toMatchObject({ state: { state: "question", read_roots: [expect.stringContaining("docs")] } });
  });
  it("inherits them without word from SessionStart", () => {
    copyFileSync(w.transcript(), w.transcript("fork"));
    session("fork");
    w.prompt("f1");
    expect(w.refusal(at("f1"))).not.toBeNull();
  });
  it("cannot slip out by accepting another task first", () => {
    fork();
    expect(w.refusal(at("f1", tool("task_accept", { task_id: OTHER })))).toContain(TASK);
    expect(w.stateName()).toBe("question");
  });
  it.each([
    ["handed over", finish, "ok", { ok: true, state: "done" }],
    ["given back", tool("task_release", { task_id: TASK }), "ok", { ok: true, state: "queued" }],
    ["given back without an answer from the server", tool("task_release", { task_id: TASK }), "error", '{"ok":false,"code":"unavailable","message":"m"}'],
    ["closed by the server", finish, "error", '{"ok":false,"code":"task_closed","message":"m"}\n\nMore from Claude Code.'],
  ] as const)("is free when the question had been %s before", (_name, call, answer, text) => {
    w.record(call, answer, text, "toolu_7");
    fork();
    expect(w.refusal(at("f1"))).toBeNull();
    expect(w.stateName()).toBe("none");
  });
  it.each([
    ["was refused as invalid", finish, "error", '{"ok":false,"code":"invalid","message":"m"}'],
    ["was declined by the person", tool("task_release", { task_id: TASK }), "error", "The user doesn't want to proceed."],
    ["is still running", finish, "pending", undefined],
    ["named another task", tool("task_finish", { task_id: OTHER }), "ok", { ok: true }],
  ] as const)("is not free when the hand over %s", (_name, call, answer, text) => {
    w.record(call, answer, text, "toolu_7");
    fork();
    expect(w.refusal(at("f1"))).not.toBeNull();
  });
  it("counts a question accepted again after it was given back", () => {
    w.record(tool("task_release", { task_id: TASK }), "ok", { ok: true }, "toolu_7");
    w.record(accept, "ok", announced, "toolu_8");
    fork();
    expect(w.refusal(at("f1"))).not.toBeNull();
  });
  it("is free when it carries only a task", () => {
    writeFileSync(w.transcript("session-1"), "");
    w.record(accept, "ok", { ...announced, kind: "task" });
    fork();
    expect(w.refusal(at("f1"))).toBeNull();
  });
  it("gets free once and for good, while the first window goes on", () => {
    fork();
    w.refusal(at("f1"));
    w.hostPid = 9;
    w.fail(tool("task_release", { task_id: TASK }), "not_found");
    w.stop({ prompt_id: "f1" });
    expect(w.refusal(at("f2"))).toBeNull();
    expect(w.refusal(at("f2"))).toBeNull();
    w.start("resume");
    w.prompt("f3");
    expect(w.refusal(at("f3"))).toBeNull();
  });

  describe("whose beginning was summarized", () => {
    const summary = (content: string) =>
      appendFileSync(w.transcript("session-1"), `${JSON.stringify({ type: "user", isCompactSummary: true, message: { content } })}\n`);
    const note = (text: string) =>
      appendFileSync(w.transcript("session-1"), `${JSON.stringify({ type: "attachment", attachment: { type: "hook_additional_context", hookEvent: "SessionStart", content: [text] } })}\n`);
    const compacted = () => {
      const outcome = w.start("compact");
      expect(outcome.code).toBe(0);
      return outcome.stdout === "" ? null : (JSON.parse(outcome.stdout).hookSpecificOutput.additionalContext as string);
    };
    beforeEach(() => writeFileSync(w.transcript("session-1"), ""));

    it("is told apart by the note our hook adds after the summary, even when the question ended elsewhere", () => {
      const text = compacted();
      expect(text).toContain(TASK);
      summary("They asked about the docs.");
      note(text as string);
      w.post(finish, { ok: true });
      w.nextPrompt("p2");
      w.refusal(at("p2"));
      fork();
      expect(w.refusal(at("f1"))).not.toBeNull();
    });
    it("is free when the noted question was handed over later", () => {
      note(compacted() as string);
      w.record(finish, "ok", { ok: true }, "toolu_7");
      fork();
      expect(w.refusal(at("f1"))).toBeNull();
    });
    it("gets no note without an open question", () => {
      w.post(finish, { ok: true });
      expect(compacted()).toBeNull();
    });
    it("is limited without a note when the summary names an open question", () => {
      summary(`Accepted ${TASK}.`);
      fork();
      expect(w.refusal(at("f1"))).not.toBeNull();
    });
    it.each([
      `<tools-used-before-summary>${accept.tool}</tools-used-before-summary> A question asks to run a build.`,
      "A ReachPath question asks to run a build.",
    ])("is limited without a note or an id while a question is open and the summary speaks of ReachPath", (text) => {
      summary(text);
      fork();
      expect(w.refusal(at("f1"))).not.toBeNull();
      expect(w.read()).toMatchObject({ state: { state: "question", task_id: TASK } });
    });
    it("is not limited by another window's question when its own calls are still there to read", () => {
      w.record(accept, "ok", announced);
      w.record(finish, "ok", { ok: true }, "toolu_7");
      summary("A ReachPath question was answered.");
      session("other");
      w.start("startup");
      w.accept("question", ["docs"], OTHER);
      fork();
      expect(w.refusal(at("f1"))).toBeNull();
    });
    it("is not limited in a resumed window, which would have a state of its own", () => {
      summary("They edited the README of ReachPath.");
      copyFileSync(w.transcript("session-1"), w.transcript("dev"));
      session("dev");
      w.start("resume");
      w.prompt("f1");
      expect(w.refusal(at("f1"))).toBeNull();
    });
    it("is limited after a resume when it began as a fork that never made a call", () => {
      summary("A ReachPath question asks to run a build.");
      fork();
      w.start("resume");
      expect(w.refusal(at("f1"))).not.toBeNull();
    });
    it("is free when the lost part never touched a task", () => {
      summary("They fixed a bug.");
      fork();
      expect(w.refusal(at("f1"))).toBeNull();
    });
    it("does not take the note from ordinary text", () => {
      w.prompt("p1", compacted() as string);
      fork();
      expect(w.refusal(at("f1"))).toBeNull();
    });
  });
});

describe("a history that cannot be read yet", () => {
  const bash = at("f1");
  const refused = /cannot read this conversation/;
  const list = at("f1", tool("tasks_list"));
  const ASKED = "11111111-2222-4333-8444-555555555555";
  /** Another window has a question open. */
  const openQuestion = () => {
    const mine = w.session;
    session(ASKED);
    w.start("startup");
    w.accept("question");
    session(mine);
  };

  it.each([
    ["a fork", "fork"],
    ["a resume without a file", "resume"],
  ])("refuses everything but the way out after %s while a question is open elsewhere", (_name, source) => {
    openQuestion();
    session("later");
    w.start(source);
    expect(w.refusal(bash)).toMatch(refused);
    expect(w.refusal(at("f1", accept))).toMatch(refused);
    expect(w.refusal(at("f1", { tool: "Read", input: { file_path: w.project } }))).toMatch(refused);
    for (const name of ["task_finish", "crm_search", "project_search"]) expect(w.refusal(at("f1", tool(name)))).toMatch(refused);
    expect(w.refusal({ ...at("f1", { tool: list.tool }), extra: { prompt_id: "f1", mcp_server: { name: "x", source: "user" } } })).toMatch(refused);
    expect(w.refusal(list)).toBeNull();
    expect(w.refusal(at("f1", { tool: "ToolSearch", input: { query: "x" } }))).toMatch(refused);
    expect(w.refusal(at("f1", tool("task_release", { task_id: TASK })))).toBeNull();
    if (source === "fork") {
      w.prompt("f0");
      expect(w.refusal(bash)).toMatch(refused); // the current prompt is not written yet
    }
    w.prompt("f1");
    expect(w.refusal(bash)).toBeNull();
  });
  it("refuses a fork that began while a question was open, even if it ended since", () => {
    openQuestion();
    session("later");
    w.start("fork");
    session(ASKED);
    w.post(finish, { ok: true });
    w.nextPrompt();
    expect(w.refusal({ tool: "Bash" })).toBeNull();
    session("later");
    expect(w.refusal(bash)).toMatch(refused);
  });

  // claude -p --resume <id> --no-session-persistence: the file is there, but nothing is added to it.
  describe("of a conversation that is not saved", () => {
    it("lets a resumed one go on when no question is open, here or elsewhere", () => {
      w.prompt("p0");
      w.start("resume");
      expect(w.refusal(bash)).toBeNull();
      w.historyWaitMs = 60_000; // checked once: a second wait would run into the test's time limit
      expect(w.refusal(bash)).toBeNull();
      openQuestion();
      expect(w.refusal(at("f2"))).toBeNull();
    });
    it("lets a resumed one go on while a question is open elsewhere, since its file is whole and was searched", () => {
      openQuestion();
      w.prompt("p0");
      w.start("resume");
      expect(w.refusal(bash)).toBeNull();
      expect(w.refusal(bash)).toBeNull();
    });
    it("does not take a fork for a resumed one, however it is opened again", () => {
      openQuestion();
      session("later");
      w.start("fork");
      w.prompt("f0");
      w.start("resume");
      expect(w.refusal(bash)).toMatch(refused);
    });
    it("names the conversation where the question is still open", () => {
      openQuestion();
      session("later");
      w.start("fork");
      expect(w.refusal(bash)).toContain(`claude --resume ${ASKED}`);
      session(ASKED);
      w.post(finish, { ok: true });
      w.nextPrompt();
      expect(w.refusal({ tool: "Bash" })).toBeNull();
      session("later");
      w.prompt_id = "f2";
      const after = w.refusal(at("f2"));
      expect(after).toMatch(refused); // this copy still holds the text
      expect(after).not.toContain("claude --resume");
    });
    it("names only a conversation whose id Claude Code could have made", () => {
      session("asked; rm");
      expect(() => w.accept("question")).toThrow();
      session("asked");
      w.accept("question");
      session("later");
      w.start("fork");
      expect(w.refusal(bash)).toMatch(refused);
      expect(w.refusal(bash)).not.toContain("--resume");
      openQuestion();
      expect(w.refusal(bash)).toContain(`claude --resume ${ASKED}`);
    });
    it("does not send the person to a second window while the first may still be at work", () => {
      openQuestion();
      session("later");
      w.start("fork");
      expect(w.refusal(bash)).toMatch(/in the window where it is open.*If no window has it open/);
    });
    it("does not pass on the word of a subagent's own file", () => {
      openQuestion();
      session("later");
      w.prompt("p0");
      w.start("resume");
      writeFileSync(join(w.base, "agent-7.jsonl"), "{}\n");
      const own = { agent_id: "a7", transcript_path: join(w.base, "agent-7.jsonl") };
      expect(w.refusal({ ...bash, extra: { ...bash.extra, ...own } })).toMatch(refused);
      expect(w.refusal(bash)).toBeNull();
      expect(w.refusal({ ...bash, extra: { ...bash.extra, ...own } })).toBeNull();
    });
    describe("after a question was given back from another session, as after /clear", () => {
      const release = tool("task_release", { task_id: TASK });
      const forkIsFree = () => {
        session(`fork-${Math.random().toString(36).slice(2)}`);
        w.start("fork");
        const refusal = w.refusal(bash);
        if (refusal !== null) expect(refusal).toContain(`claude --resume ${ASKED}`);
        return refusal === null;
      };
      const giveBackElsewhere = () => {
        openQuestion();
        session("cleared");
        w.start("clear");
        w.post(release, { ok: true });
        session(ASKED);
        expect(w.stateName()).toBe("none");
      };
      it("refuses a fork, which may be one of the conversation that still has the text", () => {
        giveBackElsewhere();
        expect(forkIsFree()).toBe(false);
        // Not a new window, nor one whose own file was searched.
        session("new");
        w.start("startup");
        expect(w.refusal(bash)).toBeNull();
        session("resumed");
        w.prompt("p0");
        w.start("resume");
        expect(w.refusal(bash)).toBeNull();
      });
      it("until that conversation gives it back itself", () => {
        giveBackElsewhere();
        w.record(accept, "ok");
        w.start("resume");
        w.prompt("p7");
        expect(w.refusal(at("p7"))).not.toBeNull();
        expect(w.refusal(at("p7", release))).toBeNull();
        w.fail(release, "not_found");
        w.stop({ prompt_id: "p7" });
        expect(forkIsFree()).toBe(true);
      });
      it("also when the same question had been given back there before", () => {
        session(ASKED);
        w.start("startup");
        w.accept("question");
        w.record(accept, "ok");
        w.post(release, { ok: true });
        w.record(release, "ok", { ok: true }, "toolu_2");
        w.nextPrompt("p2");
        w.accept("question");
        w.record(accept, "ok", undefined, "toolu_3");
        session("cleared");
        w.start("clear");
        w.post(release, { ok: true });
        session(ASKED);
        w.start("resume");
        w.prompt("p7");
        expect(w.refusal(at("p7"))).toMatch(/question in progress/);
        expect(forkIsFree()).toBe(false);
        session(ASKED);
        expect(w.refusal(at("p7", release))).toBeNull();
        w.fail(release, "not_found");
        w.stop({ prompt_id: "p7" });
        expect(forkIsFree()).toBe(true);
      });
      it.each(["saved", "not saved"])("until that conversation is searched and never got the text (%s)", (how) => {
        session(ASKED);
        w.start("startup");
        w.prompt("p1");
        expect(w.refusal(accept)).toBeNull();
        w.record(accept, "pending");
        session("cleared");
        w.start("clear");
        w.post(release, { ok: true });
        expect(forkIsFree()).toBe(false);
        session(ASKED);
        w.start("resume");
        if (how === "saved") w.prompt("p7");
        expect(w.refusal(at("p7"))).toBeNull();
        expect(forkIsFree()).toBe(true);
      });
      it("until it is given back there, also when the conversation cannot be read", () => {
        giveBackElsewhere();
        w.start("resume");
        expect(w.refusal(at("p7"))).toMatch(refused);
        const unknown = at("p7", tool("task_release", { task_id: "0".repeat(26) }));
        expect(w.refusal(unknown)).toBeNull();
        w.fail(unknown, "not_found");
        w.stop({ prompt_id: "p7" });
        expect(forkIsFree()).toBe(true);
      });
      it("does not mark a task, or a question handed over where it was asked", () => {
        session(ASKED);
        w.start("startup");
        w.accept("task");
        session("cleared");
        w.start("clear");
        w.post(release, { ok: true });
        expect(forkIsFree()).toBe(true);
        openQuestion();
        session(ASKED);
        w.post(finish, { ok: true });
        w.nextPrompt();
        w.refusal({ tool: "Bash" });
        expect(forkIsFree()).toBe(true);
      });
      it("and keeps the mark for 90 days", () => {
        giveBackElsewhere();
        const age = (days: number) => {
          const t = new Date(Date.now() - days * 86_400_000);
          utimesSync(join(w.data, "guard", `${ASKED}.seen`), t, t);
          cleanupGuardStates(w.data);
        };
        age(89);
        expect(forkIsFree()).toBe(false);
        age(91);
        expect(forkIsFree()).toBe(true);
      });
    });
    it("lets a fork go on, whose file never appears", () => {
      session("later");
      w.start("fork");
      expect(w.refusal(bash)).toBeNull();
    });
    it("still limits it when the file holds an open question", () => {
      w.record(accept, "ok");
      w.start("resume");
      expect(w.refusal(bash)).toMatch(/question in progress/);
    });
    it("still refuses a file that is there and cannot be read, or one that vanished", () => {
      mkdirSync(w.transcript());
      w.start("fork");
      expect(w.refusal(bash)).toMatch(refused);
      session("later");
      w.start("resume");
      expect(w.refusal(bash)).toMatch(refused);
    });
    it("waits once for each prompt, not for each call", () => {
      openQuestion();
      session("later");
      w.start("fork");
      w.historyWaitMs = 400;
      w.refusal(bash);
      const before = performance.now();
      for (let i = 0; i < 4; i += 1) w.refusal(bash);
      expect(performance.now() - before).toBeLessThan(350);
    });
  });

  it("lets go after task_release and the end of the turn, even if it can never be read", () => {
    openQuestion();
    session("later");
    w.start("fork");
    const release = tool("task_release", { task_id: TASK });
    expect(w.refusal(at("f1", release))).toBeNull();
    w.fail(release, "not_found");
    expect(w.refusal(bash)).not.toBeNull();
    w.stop({ prompt_id: "f1" });
    expect(w.refusal(at("f2"))).toBeNull();
    expect(w.refusal(at("f2"))).toBeNull();
  });
  it("is not taken as read from a subagent's own file", () => {
    openQuestion();
    session("later");
    w.start("fork");
    const own = join(w.base, "agent-1.jsonl");
    writeFileSync(own, `${JSON.stringify({ promptId: "f1" })}\n`);
    expect(w.refusal({ ...bash, extra: { prompt_id: "f1", agent_id: "a1", transcript_path: own } })).not.toBeNull();
    w.prompt("f1");
    expect(w.refusal({ ...bash, extra: { prompt_id: "f1", agent_id: "a1" } })).toBeNull();
  });
  it("refuses when SessionStart said nothing and a question is open in another window", () => {
    w.accept("question");
    session("later");
    expect(w.refusal(bash)).toMatch(/cannot read this conversation/);
    w.prompt("f1");
    expect(w.refusal(bash)).toBeNull();
  });
  it.each(["startup", "clear"])("does not matter after %s, which begins without a history", (source) => {
    w.accept("question");
    session("later");
    w.start(source);
    expect(w.refusal(bash)).toBeNull();
  });
  it("does not matter when SessionStart said nothing and no question is open", () => {
    expect(w.refusal(bash)).toBeNull();
    w.accept("task");
    session("later");
    expect(w.refusal(bash)).toBeNull();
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
  it("is not limited by its own accept call that is only starting", () => {
    w.record(accept, "pending");
    w.prompt("o1");
    expect(w.refusal(at("o1", tool("task_accept", { task_id: OTHER })))).toBeNull();
    w.post(tool("task_accept", { task_id: OTHER }), { ok: true, kind: "task" });
    expect(w.stateName()).toBe("task");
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
