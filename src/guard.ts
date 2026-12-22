// Entry point of the hooks: node guard.mjs <start|prompt|pre|post|post-failure|permission|stop|end>, with the hook input on stdin.
// It opens no network connection and does not read the computer key that Claude Code puts in its environment.
import { runGuard } from "./guard/run.ts";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
// Without input runGuard fails, which blocks in `pre`.
process.stdin.on("error", () => finish(""));
process.stdin.on("end", () => finish(input));

function finish(text: string): void {
  const { CLAUDE_PLUGIN_DATA, CLAUDE_PROJECT_DIR } = process.env;
  const outcome = runGuard(process.argv[2], text, { CLAUDE_PLUGIN_DATA, CLAUDE_PROJECT_DIR }, process.ppid);
  process.exitCode = outcome.code;
  if (outcome.stdout !== "") process.stdout.write(outcome.stdout);
  if (outcome.stderr !== "") process.stderr.write(`${outcome.stderr}\n`);
}
