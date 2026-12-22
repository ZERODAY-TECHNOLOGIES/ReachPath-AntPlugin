import { describe, expect, it } from "vitest";
import { createLog } from "../../src/log.ts";

const capture = () => {
  const lines: string[] = [];
  return { lines, log: createLog((line) => lines.push(line)) };
};

describe("log", () => {
  it("writes one line with the event and the allowed fields", () => {
    const { lines, log } = capture();
    log("task_accepted", { task_id: "01JFABC0000000000000000000", state: "question", status: 200, ms: 12 });
    expect(lines).toEqual(["reachpath task_accepted task_id=01JFABC0000000000000000000 state=question status=200 ms=12\n"]);
  });

  it("drops values that are not ids, states, codes or durations", () => {
    const { lines, log } = capture();
    log("request_failed", { code: "some free text", state: "/work/project", task_id: "a\nb" });
    expect(lines).toEqual(["reachpath request_failed code=? state=? task_id=?\n"]);
  });

  it("masks a key even when it looks like an id", () => {
    const { lines, log } = capture();
    log("x", { code: "rpc_" + "A".repeat(43) });
    expect(lines.join("")).not.toContain("AAAA");
  });
});
