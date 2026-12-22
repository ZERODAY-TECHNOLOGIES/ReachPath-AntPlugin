import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { OTHER, TASK, Window, tool } from "./helpers.ts";

let w: Window;
beforeEach(() => {
  w = new Window();
});
afterEach(() => w.close());

// Random turns, checked against the one promise that matters: from the moment a question's text is in the
// conversation until a turn ends after it was handed over, nothing but checked reading goes through.
it("whatever the order of events, a question's text never runs anything", () => {
  let seed = 7;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  const pick = <T,>(list: readonly T[]): T => list[random(list.length)] as T;
  let delivered = 0;
  let freed = 0;

  for (let run = 0; run < 90; run += 1) {
    w.session = `run-${run}`;
    w.start("startup");
    let question: string | null = null; // the question whose text the model has
    let handed = false;
    let prompt = 0;
    const now = () => ({ extra: { prompt_id: `p${prompt}` } });
    const log: string[] = [];
    for (let step = 0; step < 25; step += 1) {
      const id = pick([TASK, TASK, OTHER]);
      const action = pick(["accept", "accept", "finish", "release", "stop", "stop, continued", "subagent stop", "permission", "answers"]);
      const result = pick(["question", "question", "task", "fail", "lost"]);
      log.push(`${action} ${id === TASK ? "A" : "B"} ${result}`);
      if (action === "stop") {
        w.stop(now().extra);
        prompt += 1;
        if (question !== null && handed) {
          question = null;
          freed += 1;
        }
      } else if (action === "stop, continued") w.stop(now().extra);
      else if (action === "subagent stop") w.stop({ agent_id: "a1" });
      else if (action === "permission") w.run("permission", w.body("PermissionRequest", { tool_name: "Bash", tool_input: {} }));
      else if (action === "accept") {
        const call = { ...tool("task_accept", { task_id: id }), ...now() };
        if (w.refusal(call) !== null) continue;
        // The same task always comes back as the same kind.
        const kind = question === id ? "question" : result;
        if (kind === "fail") w.fail(call, "task_taken");
        else if (kind !== "lost") w.post(call, { ok: true, id, kind, read_roots: ["docs"] });
        if (kind === "question") {
          question = id;
          handed = false;
          delivered += 1;
        }
      } else {
        const call = tool(action === "finish" ? "task_finish" : action === "release" ? "task_release" : "task_answers", { task_id: id });
        Object.assign(call, now());
        if (w.refusal(call) !== null) continue;
        const failed = result === "fail";
        if (failed) w.fail(call, "network");
        else if (result !== "lost") w.post(call, { ok: true });
        if (id === question && result !== "lost" && (action === "release" || (action === "finish" && !failed))) handed = true;
      }
      if (question !== null) {
        const context = log.join(", ");
        expect(w.refusal({ tool: pick(["Bash", "Write", "WebFetch", "Agent", "mcp__other__x"]), ...now() }), context).not.toBeNull();
        expect(w.refusal({ tool: "Read", input: { file_path: join(w.project, "src", "main.ts") }, ...now() }), context).not.toBeNull();
      }
    }
  }
  expect(delivered).toBeGreaterThan(30);
  expect(freed).toBeGreaterThan(8);
}, 30_000);
