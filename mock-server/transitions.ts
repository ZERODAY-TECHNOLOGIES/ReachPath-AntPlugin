import type { TaskState } from "../src/contract.ts";

/**
 * Every move a task can make, in one place. A pair that is not here is refused.
 * An interrupted task never starts again by itself: it may already have
 * changed something on the computer.
 */
const table = {
  draft: { queue: "queued", hold: "pending_approval", cancel: "cancelled" },
  pending_approval: { approve: "queued", reject: "declined", cancel: "cancelled", expire: "expired" },
  queued: { hold: "pending_approval", accept: "running", cancel: "cancelled", expire: "expired" },
  running: {
    wait_in_window: "waiting_in_window",
    ask_requester: "waiting_for_requester",
    finish_done: "done",
    finish_failed: "failed",
    finish_declined: "declined",
    release_question: "queued",
    release_task: "declined",
    cancel: "cancelled",
    lose_lease: "interrupted",
  },
  waiting_in_window: { resume: "running", cancel: "cancelled", lose_lease: "interrupted" },
  waiting_for_requester: { resume: "running", cancel: "cancelled", lose_lease: "interrupted" },
  done: {},
  failed: {},
  declined: {},
  cancelled: {},
  expired: {},
  interrupted: {},
} as const satisfies Record<TaskState, Record<string, TaskState>>;

type ActionOf<Row> = Row extends unknown ? keyof Row : never;
export type TaskAction = ActionOf<(typeof table)[TaskState]>;

export const taskActions = [...new Set(Object.values(table).flatMap((row) => Object.keys(row)))] as TaskAction[];

export function nextState(from: TaskState, action: TaskAction): TaskState | undefined {
  const row: Partial<Record<TaskAction, TaskState>> = table[from];
  return row[action];
}

export function isActive(state: TaskState): boolean {
  return nextState(state, "lose_lease") !== undefined;
}

export function isClosed(state: TaskState): boolean {
  return Object.keys(table[state]).length === 0;
}
