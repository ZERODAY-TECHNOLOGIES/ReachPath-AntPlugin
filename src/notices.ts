// Channel notices. A notice only says that something is waiting; the text always comes through a tool.

export type ChannelNotice = {
  method: "notifications/claude/channel";
  params: { content: string; meta: Record<string, string> };
};

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** One line, at most 60 characters, without markup, double quotes or control characters. */
export function cleanName(name: string): string {
  const cleaned = name
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .replace(/[\p{Cf}<>"`\u201c\u201d\u201e\u00ab\u00bb]/gu, "")
    .replace(/'/g, "\u2019")
    .replace(/ {2,}/g, " ")
    .trim();
  return [...cleaned].slice(0, 60).join("").trim() || "someone";
}

export type Notices = ReturnType<typeof createNotices>;

export function createNotices(send: (notice: ChannelNotice) => Promise<void>) {
  const sent = new Set<string>();

  // The server cannot know whether Claude Code delivered a notice, so a failed send is not an error.
  async function once(key: string, content: string, meta: Record<string, string>, again = false) {
    if (sent.has(key) && !again) return;
    sent.add(key);
    try {
      await send({ method: "notifications/claude/channel", params: { content, meta } });
    } catch {
      // The list of waiting tasks stays available on request.
    }
  }

  return {
    async available(task: { task_id: string; kind: "question" | "task"; requested_by: string }, { again = false } = {}) {
      if (!ID.test(task.task_id)) return;
      const name = cleanName(task.requested_by);
      await once(
        `available ${task.task_id}`,
        `You have a ReachPath ${task.kind} from ${name}. Call task_accept to read it.`,
        {
          task_id: task.task_id,
          kind: task.kind,
          requested_by: name,
        },
        again,
      );
    },
    async answered(answer: { task_id: string; question_id: string }) {
      if (!ID.test(answer.task_id) || !ID.test(answer.question_id)) return;
      await once(
        `answered ${answer.question_id}`,
        "Your question about the ReachPath task was answered. Call task_answers to read the answer.",
        {
          task_id: answer.task_id,
          kind: "answer",
          question_id: answer.question_id,
        },
      );
    },
    async cancelled(task: { task_id: string }) {
      if (!ID.test(task.task_id)) return;
      await once(
        `cancelled ${task.task_id}`,
        "The ReachPath task was cancelled. Stop working on it. What was already done on this computer stays as it is.",
        {
          task_id: task.task_id,
          kind: "cancelled",
        },
      );
    },
  };
}
