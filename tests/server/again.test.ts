import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createAgain } from "../../src/again.ts";

const [a, b, c, d] = ["A", "B", "C", "D"].map((x) => `01JFABC000000000000000000${x}`) as [string, string, string, string];
const waitingTask = (id: string) => ({ id, kind: "question" as const });

let stop: AbortController;
afterEach(() => stop.abort());

/** At this scale the note is read every 5 ms, for 1.5 s at most. */
function setup(over: { waiting?: () => Promise<Array<{ id: string }>>; timeScale?: number } = {}) {
  stop = new AbortController();
  const notes = new Map<string, { ended_prompt: string }>();
  const seen = { notices: [] as string[], lists: 0, reads: 0 };
  let list: Array<{ id: string }> = [];
  const again = createAgain<{ id: string }>({
    note: (id) => {
      seen.reads++;
      return notes.get(id) ?? null;
    },
    waiting: async () => {
      seen.lists++;
      return over.waiting ? over.waiting() : list;
    },
    announce: async (task) => {
      seen.notices.push(task.id);
    },
    timeScale: over.timeScale ?? 0.005,
    signal: stop.signal,
    log: () => {},
  });
  return { again, seen, notes, wait: (...ids: string[]) => (list = ids.map(waitingTask)) };
}

describe("announcing again after a task", () => {
  it("waits until the turn has ended, then announces every waiting task once", async () => {
    const { again, seen, notes, wait } = setup();
    wait(b, c);
    notes.set(a, { ended_prompt: "" });
    const done = again.handedOver(a, "finish", "question");
    await delay(60);
    expect(seen).toMatchObject({ notices: [], lists: 0 });
    notes.set(a, { ended_prompt: "p1" });
    await done;
    expect(seen.notices).toEqual([b, c]);
    await delay(60);
    expect(seen).toMatchObject({ notices: [b, c], lists: 1 });
  });

  it("takes a note that is gone again for a turn that has ended", async () => {
    const { again, seen, notes, wait } = setup();
    wait(b);
    notes.set(a, { ended_prompt: "" });
    const done = again.handedOver(a, "finish", "question");
    await delay(30);
    notes.delete(a);
    await done;
    expect(seen.notices).toEqual([b]);
  });

  it.each(["there is no note", "the note never says that the turn ended"])("gives up when %s", async (reason) => {
    const { again, seen, notes, wait } = setup({ timeScale: 0.0005 });
    wait(b);
    if (reason !== "there is no note") notes.set(a, { ended_prompt: "" });
    await again.handedOver(a, "finish", "question");
    const { reads } = seen;
    expect(reads).toBeGreaterThan(5);
    await delay(50);
    expect(seen).toEqual({ notices: [], lists: 0, reads });
  });

  it.each([true, false])("after an action, waits only until the guard lets go of it (it has a note: %s)", async (hasNote) => {
    const { again, seen, notes, wait } = setup();
    wait(b);
    if (hasNote) notes.set(a, { ended_prompt: "" });
    const done = again.handedOver(a, "finish", "task");
    if (hasNote) {
      await delay(60);
      expect(seen.notices).toEqual([]);
      notes.delete(a);
    }
    await done;
    expect(seen.notices).toEqual([b]);
    await again.handedOver(a, "finish", "task");
    expect(seen).toMatchObject({ notices: [b], lists: 1 });
  });

  it("stops when the window closes, also while the list is on its way", async () => {
    const first = setup();
    first.notes.set(a, { ended_prompt: "" });
    const waiting = first.again.handedOver(a, "finish", "question");
    stop.abort();
    await waiting;
    expect(first.seen).toMatchObject({ notices: [], lists: 0 });

    const second = setup({
      waiting: async () => {
        stop.abort();
        return [waitingTask(b)];
      },
    });
    second.notes.set(a, { ended_prompt: "p1" });
    await second.again.handedOver(a, "finish", "question");
    expect(second.seen).toMatchObject({ notices: [], lists: 1 });
  });

  it("announces nothing after a task was given back, and never announces that one again", async () => {
    const { again, seen, notes, wait } = setup();
    for (const id of [a, b, c]) notes.set(id, { ended_prompt: "p1" });
    wait(a, d);
    await again.handedOver(a, "release", "question");
    await again.handedOver(b, "release", "task");
    expect(seen).toMatchObject({ notices: [], lists: 0 });
    for (let i = 0; i < 3; i++) await again.handedOver(c, "finish", "question");
    expect(seen).toMatchObject({ notices: [d], lists: 1 });
  });

  it("drops a round that is still waiting when a task is given back", async () => {
    const { again, seen, notes, wait } = setup();
    wait(c);
    notes.set(a, { ended_prompt: "" });
    const done = again.handedOver(a, "finish", "question");
    await again.handedOver(b, "release", "question");
    notes.set(a, { ended_prompt: "p1" });
    await done;
    expect(seen).toMatchObject({ notices: [], lists: 0 });
  });

  it("goes on waiting when the same finish is repeated", async () => {
    const { again, seen, notes, wait } = setup();
    wait(c);
    notes.set(a, { ended_prompt: "" });
    const done = again.handedOver(a, "finish", "question");
    await again.handedOver(a, "finish", "question");
    notes.set(a, { ended_prompt: "p1" });
    await done;
    expect(seen).toMatchObject({ notices: [c], lists: 1 });
  });

  it("follows only the last question", async () => {
    const { again, seen, notes, wait } = setup();
    wait(c);
    notes.set(a, { ended_prompt: "" });
    notes.set(b, { ended_prompt: "" });
    const both = [again.handedOver(a, "finish", "question"), again.handedOver(b, "finish", "question")];
    for (const id of [a, b]) notes.set(id, { ended_prompt: "p1" });
    await Promise.all(both);
    expect(seen).toMatchObject({ notices: [c], lists: 1 });
  });

  it("survives a list that cannot be read", async () => {
    const { again, seen, notes } = setup({ waiting: () => Promise.reject(new Error("x")) });
    notes.set(a, { ended_prompt: "p1" });
    await again.handedOver(a, "finish", "question");
    expect(seen.notices).toEqual([]);
  });
});
