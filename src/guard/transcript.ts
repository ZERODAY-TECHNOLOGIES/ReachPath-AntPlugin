// What the conversation on disk says about a task. The guard asks only when its own file is not enough:
// a call that never reported back, or a conversation that continues under a new session id.
// The format is Claude Code's own and may change, so an answer that is not clear keeps the limits.
import { readFileSync } from "node:fs";
import { OWN_PREFIX, endsTask, isRecord, parseToolResult } from "./input.ts";

export type CallResult = { status: "pending" } | { status: "error" | "ok"; answer: Record<string, unknown> | null };

/** A question in the conversation that was never handed over. The answer to task_accept is null when it is no longer there. */
export interface OpenQuestion {
  taskId: string;
  answer: Record<string, unknown> | null;
}

/** Added to the conversation after a summary, which may leave the task out. Written and recognized here. */
export const compactNote = (taskId: string) =>
  `ReachPath question ${taskId} is still open in this conversation. Its limits still apply. Answer with task_finish.`;
const COMPACT_NOTE = /^ReachPath question ([A-Za-z0-9_-]{1,64}) is still open in this conversation\./;

/** The conversation; "missing" when Claude Code has written none, "unreadable" when it is there and cannot be read. */
export function readTranscript(path: unknown): Buffer | "missing" | "unreadable" {
  if (typeof path !== "string" || path === "") return "unreadable";
  try {
    return readFileSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
}

/** `from` is where the call was written: its result comes later. */
export function callResult(transcript: Buffer, toolUseId: string, from = 0): CallResult {
  for (const { entry } of linesWith(transcript, [toolUseId], from)) {
    for (const block of blocks(entry)) {
      if (block["type"] !== "tool_result" || block["tool_use_id"] !== toolUseId) continue;
      return { status: block["is_error"] === true ? "error" : "ok", answer: parseToolResult(block["content"]) };
    }
  }
  return { status: "pending" };
}

/**
 * Finds a question whose text the model may still have in front of it, handed over by nobody.
 * `elsewhere` are the questions open in other sessions, which tell what a summary may have left out. Only a `copy`
 * of a conversation can hold one that its summary does not name: the conversation itself has a state of its own.
 */
export function findOpenQuestion(transcript: Buffer, elsewhere: readonly string[], copy: boolean): OpenQuestion | null {
  const open = new Map<string, OpenQuestion>();
  const known = new Set<string>();
  let accepted = false;
  const add = (taskId: string, answer: OpenQuestion["answer"]) => {
    open.delete(taskId);
    open.set(taskId, { taskId, answer });
    known.add(taskId);
  };

  for (const { entry, end } of linesWith(transcript, [OWN_PREFIX, "ReachPath question", '"isCompactSummary":true'])) {
    if (entry["isCompactSummary"] === true) {
      // What the summary replaced is missing here only in a forked conversation; otherwise the calls above tell more.
      const text = JSON.stringify(entry["message"] ?? "");
      const named = elsewhere.find((id) => text.includes(id) && !known.has(id));
      const unnamed = !copy || accepted || !/reachpath/i.test(text) ? undefined : elsewhere.find((id) => !known.has(id));
      const carried = named ?? unnamed;
      if (carried !== undefined) add(carried, null);
      continue;
    }
    for (const taskId of notedTasks(entry)) if (!open.has(taskId)) add(taskId, null);
    for (const block of blocks(entry)) {
      const { type, name, input, id } = block;
      if (type !== "tool_use" || typeof name !== "string" || !name.startsWith(OWN_PREFIX) || !isRecord(input)) continue;
      const own = name.slice(OWN_PREFIX.length);
      const taskId = input["task_id"];
      if (typeof taskId !== "string" || !["task_accept", "task_finish", "task_release"].includes(own)) continue;
      if (own === "task_accept") accepted = true;
      const result = callResult(transcript, String(id), end);
      if (result.status === "pending") continue; // Its answer is not in this conversation.
      const ok = result.status === "ok" && result.answer?.["ok"] !== false;
      if (own === "task_accept") {
        if (ok && result.answer?.["kind"] !== "task") add(taskId, result.answer);
      } else if (ok || (result.answer !== null && endsTask(own, result.answer["code"]))) {
        // A call the person declined has no answer from ReachPath and ends nothing.
        open.delete(taskId);
        known.add(taskId);
      }
    }
  }
  return [...open.values()].at(-1) ?? null;
}

function notedTasks(entry: Record<string, unknown>): string[] {
  const attachment = entry["attachment"];
  if (entry["type"] !== "attachment" || !isRecord(attachment)) return [];
  if (attachment["type"] !== "hook_additional_context" || attachment["hookEvent"] !== "SessionStart") return [];
  return [attachment["content"]].flat().flatMap((text) => {
    const id = typeof text === "string" ? COMPACT_NOTE.exec(text)?.[1] : undefined;
    return id === undefined ? [] : [id];
  });
}

export function holdsPrompt(transcript: Buffer, promptId: string): boolean {
  for (const { entry } of linesWith(transcript, [promptId])) if (entry["promptId"] === promptId) return true;
  return false;
}

/** The entries that contain one of the texts, in order, without parsing the rest of what can be a very large file. */
function* linesWith(
  transcript: Buffer, texts: readonly string[], from = 0,
): Generator<{ entry: Record<string, unknown>; end: number }> {
  const next = texts.map((text) => (text === "" ? -1 : transcript.indexOf(text, from)));
  for (;;) {
    const hits = next.filter((hit) => hit !== -1);
    if (hits.length === 0) return;
    const hit = Math.min(...hits);
    const start = transcript.lastIndexOf(10, hit) + 1;
    const newline = transcript.indexOf(10, hit);
    const end = newline === -1 ? transcript.length : newline;
    try {
      const entry: unknown = JSON.parse(transcript.toString("utf8", start, end));
      if (isRecord(entry)) yield { entry, end };
    } catch {
      // The last line may still be on its way to the disk.
    }
    texts.forEach((text, i) => {
      const at = next[i] as number;
      if (at !== -1 && at < end) next[i] = transcript.indexOf(text, end);
    });
  }
}

function blocks(entry: Record<string, unknown>): Record<string, unknown>[] {
  const message = entry["message"];
  const content = isRecord(message) ? message["content"] : null;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}
