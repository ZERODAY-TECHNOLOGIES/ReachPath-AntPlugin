// Announces waiting tasks again after a task was finished in this window. Not after one was given back: that is how a
// person takes the window, and the server cannot tell it from a decision of the model. They stay in tasks_list.
//
// A notice that arrives while the window is busy joins the running turn, where the next task cannot be accepted yet,
// and nothing would wake the window afterwards. After a question its limits hold until the turn ends, so the second
// notice waits for that. After an action nothing is limited any more: the notice is of use in the running turn too.
import { setTimeout as delay } from "node:timers/promises";
import type { Log } from "./log.ts";

const LOOK_MS = 1_000;
/** Claude Code reports no end of a turn after Esc or an API error, so the wait has an end of its own. */
const LOOKS = 300;

export type HandedOver = (taskId: string, how: "finish" | "release", kind: "question" | "task") => Promise<void>;

export function createAgain<Task extends { id: string }>(options: {
  /** What the guard wrote about the task. After a question, `ended_prompt` is empty until the turn has ended. */
  note: (taskId: string) => { ended_prompt: string } | null;
  waiting: () => Promise<Task[]>;
  announce: (task: Task) => Promise<void>;
  timeScale: number;
  signal: AbortSignal;
  log: Log;
}): { handedOver: HandedOver } {
  const { note, waiting, announce, timeScale, signal, log } = options;
  const done = new Set<string>();
  const givenBack = new Set<string>();
  let last = 0;

  async function isFree(taskId: string, isAction: boolean, mine: number): Promise<boolean> {
    let known = isAction || note(taskId) !== null;
    for (let i = 0; i < LOOKS; i++) {
      await delay(LOOK_MS * timeScale, undefined, { signal }).catch(() => {});
      if (signal.aborted || mine !== last) return false;
      const found = note(taskId);
      // The guard removes its note about a question when the next turn begins, and the one about an action at once.
      if (found ? found.ended_prompt !== "" : known) return true;
      known ||= found !== null;
    }
    return false;
  }

  return {
    async handedOver(taskId, how, kind) {
      if (how === "release") {
        last++;
        givenBack.add(taskId);
        return;
      }
      // Once for each task, so that this can never turn into a loop.
      if (done.has(taskId)) return;
      done.add(taskId);
      if (!(await isFree(taskId, kind === "task", ++last))) return;
      try {
        for (const task of await waiting()) {
          if (signal.aborted) return;
          if (!givenBack.has(task.id)) await announce(task);
        }
      } catch {
        log("announce_failed");
      }
    },
  };
}
