// What the conversation on disk says about a task. The guard asks only when its own file is not enough:
// a call that never reported back, or a conversation that continues under a new session id.
// The format is Claude Code's own and may change, so an answer that is not clear keeps the limits.
import { readFileSync } from "node:fs";
import { OWN_PREFIX, isRecord, parseToolResult } from "./input.ts";

export type CallResult = { status: "pending" } | { status: "error" } | { status: "ok"; answer: Record<string, unknown> | null };

/** The conversation, or null when there is nothing to read. */
export function readTranscript(path: unknown): Buffer | null {
  if (typeof path !== "string" || path === "") return null;
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

export function callResult(transcript: Buffer, toolUseId: string): CallResult {
  for (const entry of linesWith(transcript, toolUseId)) {
    for (const block of blocks(entry)) {
      if (block["type"] !== "tool_result" || block["tool_use_id"] !== toolUseId) continue;
      return block["is_error"] === true ? { status: "error" } : { status: "ok", answer: parseToolResult(block["content"]) };
    }
  }
  return { status: "pending" };
}

/** True when the model may have this task's text in front of it. */
export function carriesTask(transcript: Buffer, taskId: string): boolean {
  for (const entry of linesWith(transcript, taskId)) {
    if (entry["isCompactSummary"] === true) return true;
    for (const block of blocks(entry)) {
      const accepts =
        block["type"] === "tool_use" &&
        block["name"] === `${OWN_PREFIX}task_accept` &&
        isRecord(block["input"]) &&
        block["input"]["task_id"] === taskId;
      if (accepts && callResult(transcript, String(block["id"])).status !== "error") return true;
    }
  }
  return false;
}

export function holdsPrompt(transcript: Buffer, promptId: string): boolean {
  if (promptId === "") return false;
  for (const entry of linesWith(transcript, promptId)) if (entry["promptId"] === promptId) return true;
  return false;
}

/** The entries that contain a text, without parsing the rest of what can be a very large file. */
function* linesWith(transcript: Buffer, text: string): Generator<Record<string, unknown>> {
  if (text === "") return;
  for (let hit = transcript.indexOf(text); hit !== -1; ) {
    const start = transcript.lastIndexOf(10, hit) + 1;
    const end = transcript.indexOf(10, hit);
    const line = transcript.toString("utf8", start, end === -1 ? transcript.length : end);
    try {
      const entry: unknown = JSON.parse(line);
      if (isRecord(entry)) yield entry;
    } catch {
      // The last line may still be on its way to the disk.
    }
    if (end === -1) return;
    hit = transcript.indexOf(text, end);
  }
}

function blocks(entry: Record<string, unknown>): Record<string, unknown>[] {
  const message = entry["message"];
  const content = isRecord(message) ? message["content"] : null;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}
