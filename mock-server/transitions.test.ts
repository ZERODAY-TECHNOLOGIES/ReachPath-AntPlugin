import { describe, expect, it } from "vitest";
import { TaskState } from "../src/contract.ts";
import { type TaskAction, isActive, isClosed, nextState, taskActions } from "./transitions.ts";

/** Every allowed move. Whatever is missing here must be refused. */
const allowed: Array<[TaskState, TaskAction, TaskState]> = [
  ["draft", "queue", "queued"],
  ["draft", "hold", "pending_approval"],
  ["draft", "cancel", "cancelled"],
  ["pending_approval", "approve", "queued"],
  ["pending_approval", "reject", "declined"],
  ["pending_approval", "cancel", "cancelled"],
  ["pending_approval", "expire", "expired"],
  ["queued", "hold", "pending_approval"],
  ["queued", "accept", "running"],
  ["queued", "cancel", "cancelled"],
  ["queued", "expire", "expired"],
  ["running", "wait_in_window", "waiting_in_window"],
  ["running", "ask_requester", "waiting_for_requester"],
  ["running", "finish_done", "done"],
  ["running", "finish_failed", "failed"],
  ["running", "finish_declined", "declined"],
  ["running", "release_question", "queued"],
  ["running", "release_task", "declined"],
  ["running", "cancel", "cancelled"],
  ["running", "lose_lease", "interrupted"],
  ["waiting_in_window", "resume", "running"],
  ["waiting_in_window", "cancel", "cancelled"],
  ["waiting_in_window", "lose_lease", "interrupted"],
  ["waiting_for_requester", "resume", "running"],
  ["waiting_for_requester", "cancel", "cancelled"],
  ["waiting_for_requester", "lose_lease", "interrupted"],
];

describe("task transitions", () => {
  for (const from of TaskState.options) {
    for (const action of taskActions) {
      const to = allowed.find(([f, a]) => f === from && a === action)?.[2];
      it(`${from} + ${action} -> ${to ?? "refused"}`, () => {
        expect(nextState(from, action)).toBe(to);
      });
    }
  }

  it("counts the running state and both waits as active", () => {
    expect(TaskState.options.filter(isActive)).toEqual(["running", "waiting_in_window", "waiting_for_requester"]);
  });

  it("never lets a closed task move again", () => {
    expect(TaskState.options.filter(isClosed)).toEqual([
      "done",
      "failed",
      "declined",
      "cancelled",
      "expired",
      "interrupted",
    ]);
  });
});
