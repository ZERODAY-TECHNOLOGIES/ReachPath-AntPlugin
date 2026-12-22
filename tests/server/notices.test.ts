import { describe, expect, it } from "vitest";
import { cleanName, createNotices } from "../../src/notices.ts";

const id = "01JFABC0000000000000000000";
const setup = () => {
  const sent: any[] = [];
  return {
    sent,
    notices: createNotices(async (n) => {
      sent.push(n);
    }),
  };
};

describe("cleanName", () => {
  it("keeps one line without markup, quotes or control characters", () => {
    expect(cleanName('Ada\n<b>"Lovelace"</b>\u0007\u202e “x”')).toBe("Ada bLovelace/b x");
  });
  it("keeps names with apostrophes and accents, without a straight quote", () => {
    expect(cleanName("Zoë O'Hara")).toBe("Zoë O\u2019Hara");
  });
  it("cuts at 60 characters without splitting one", () => {
    expect([...cleanName("😀".repeat(80))]).toHaveLength(60);
  });
  it("never returns an empty name", () => {
    expect(cleanName('<>"')).toBe("someone");
  });
});

describe("notices", () => {
  it("announces a question in the exact form", async () => {
    const { sent, notices } = setup();
    await notices.available({ task_id: id, kind: "question", requested_by: "Ada" });
    expect(sent).toEqual([
      {
        method: "notifications/claude/channel",
        params: {
          content: "You have a ReachPath question from Ada. Call task_accept to read it.",
          meta: { task_id: id, kind: "question", requested_by: "Ada" },
        },
      },
    ]);
  });

  it("announces each task once, however often it is seen", async () => {
    const { sent, notices } = setup();
    for (let i = 0; i < 3; i++) await notices.available({ task_id: id, kind: "task", requested_by: "Ada" });
    expect(sent).toHaveLength(1);
    expect(sent[0].params.content).toBe("You have a ReachPath task from Ada. Call task_accept to read it.");
  });

  it("can announce a waiting task again, and counts that as announced", async () => {
    const { sent, notices } = setup();
    const task = { task_id: id, kind: "question", requested_by: "Ada" } as const;
    await notices.available(task, { again: true });
    await notices.available(task);
    await notices.available(task, { again: true });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it("announces each answer once and a cancellation once", async () => {
    const { sent, notices } = setup();
    await notices.answered({ task_id: id, question_id: "q1" });
    await notices.answered({ task_id: id, question_id: "q1" });
    await notices.answered({ task_id: id, question_id: "q2" });
    await notices.cancelled({ task_id: id });
    await notices.cancelled({ task_id: id });
    expect(sent.map((n) => n.params.meta)).toEqual([
      { task_id: id, kind: "answer", question_id: "q1" },
      { task_id: id, kind: "answer", question_id: "q2" },
      { task_id: id, kind: "cancelled" },
    ]);
  });

  it("drops ids that are not plain identifiers and survives a failed send", async () => {
    const { sent, notices } = setup();
    await notices.available({ task_id: 'x" onload="y', kind: "task", requested_by: "Ada" });
    expect(sent).toHaveLength(0);
    const broken = createNotices(async () => {
      throw new Error("closed");
    });
    await broken.available({ task_id: id, kind: "task", requested_by: "Ada" });
  });
});
