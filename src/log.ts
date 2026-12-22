// The log goes to stderr only: stdout is the MCP protocol.
// It holds ids, states, codes and durations. Anything else is replaced with "?".
import { redact } from "./redact.ts";

export type LogFields = Partial<
  Record<"task_id" | "instance_id" | "state" | "status" | "code" | "attempt" | "ms", string | number>
>;
export type Log = (event: string, fields?: LogFields) => void;

const SAFE = /^[A-Za-z0-9_.-]{1,64}$/;

export function createLog(write: (line: string) => void = (line) => void process.stderr.write(line)): Log {
  return (event, fields = {}) => {
    const parts = Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => `${name}=${SAFE.test(String(value)) ? value : "?"}`);
    write(redact(["reachpath", event, ...parts].join(" ")) + "\n");
  };
}
