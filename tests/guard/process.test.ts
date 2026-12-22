import { spawn } from "node:child_process";
import { readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OTHER, PLUGIN_TOOLS, PREFIX, TASK, Window } from "./helpers.ts";

// The real program: bundled as it is shipped, one process per hook call.
let out: string;
let program: string;
beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), "guard build "));
  program = join(out, "guard.mjs");
  await build({
    entryPoints: [join(import.meta.dirname, "../../src/guard.ts")],
    outfile: program, bundle: true, platform: "node", format: "esm", target: "node20",
  });
});
afterAll(() => rmSync(out, { recursive: true, force: true }));

let w: Window;
beforeEach(() => {
  w = new Window();
});
afterEach(() => w.close());

const KEY = "key-that-must-not-appear";
function hook(command: string, input: string, env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [program, command], {
      env: { ...process.env, CLAUDE_PLUGIN_DATA: w.data, CLAUDE_PROJECT_DIR: w.project, CLAUDE_PLUGIN_OPTION_COMPUTER_KEY: KEY, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}
const own = { mcp_server: { name: "plugin:reachpath:reachpath", source: "plugin" } };
const pre = (tool_name: string, tool_input: unknown = {}) => hook("pre", w.body("PreToolUse", { tool_name, tool_input }));
const preOwn = (name: string, task_id: string) =>
  hook("pre", w.body("PreToolUse", { tool_name: PREFIX + name, tool_input: { task_id }, ...own }));
const postAccept = (task_id: string, kind: string) =>
  hook("post", w.body("PostToolUse", {
    tool_name: `${PREFIX}task_accept`, tool_input: { task_id }, ...own,
    tool_response: [{ type: "text", text: JSON.stringify({ ok: true, kind, read_roots: ["docs"] }) }],
  }));
const failAccept = (task_id: string) =>
  hook("post-failure", w.body("PostToolUseFailure", {
    tool_name: `${PREFIX}task_accept`, tool_input: { task_id }, tool_use_id: "toolu_1", ...own, error: '{"ok":false,"code":"task_taken"}',
  }));

describe("as a process", () => {
  it("is silent when it allows, prints one JSON object when it refuses, exits 2 when it cannot decide", async () => {
    expect(await pre("Bash")).toEqual({ code: 0, stdout: "", stderr: "" });
    w.put({ state: "question" });
    const refused = await pre("Bash");
    expect(refused).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(refused.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(await hook("pre", "")).toMatchObject({ code: 2, stdout: "" });
    expect(await hook("pre", w.body("PreToolUse", { tool_name: "Bash", tool_input: {} }), { CLAUDE_PLUGIN_DATA: "" })).toMatchObject({ code: 2 });
  });
  it("waits a moment for a conversation that is still on its way to the disk", async () => {
    w.put({ state: "question" }); // open in another window
    w.session = "fork";
    await hook("start", w.body("SessionStart", { source: "fork" }));
    const answer = pre("Bash");
    await new Promise((resolve) => setTimeout(resolve, 400));
    w.prompt("p1");
    expect(await answer).toEqual({ code: 0, stdout: "", stderr: "" });
  });
  it("takes large input", async () => {
    w.put({ state: "question" });
    expect((await pre("Write", { content: "é".repeat(4_000_000) })).stdout).toContain("deny");
  });
  it("records its parent process and never the key", async () => {
    await preOwn("task_accept", TASK);
    const text = readFileSync(join(w.data, "guard", `${w.session}.json`), "utf8");
    expect(JSON.parse(text).host_pid).toBe(process.pid);
    expect(text).not.toContain(KEY);
  });
  it("holds no network or child process module, and no mention of the key", () => {
    const code = readFileSync(program, "utf8");
    expect(code).not.toMatch(/fetch\(|WebSocket|COMPUTER_KEY|CLAUDE_PLUGIN_OPTION|REACHPATH_KEY|node:(http|https|http2|net|tls|dgram|dns|child_process)/);
  });
});

describe("at the same time", () => {
  it("everything that starts after the accept call was let through is stopped, before its text exists", async () => {
    await preOwn("task_accept", TASK);
    const results = await Promise.all(Array.from({ length: 12 }, () => pre("Bash", { command: "x" })));
    expect(results.every((result) => result.stdout.includes("deny"))).toBe(true);
  });
  it("only one of many accept calls gets through, and the file stays whole", async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `TASK-${index}`);
    const results = await Promise.all(ids.map((id) => preOwn("task_accept", id)));
    const through = ids.filter((_, index) => results[index]?.code === 0 && results[index]?.stdout === "");
    expect(through).toHaveLength(1);
    expect(w.read()).toMatchObject({ status: "ok", state: { state: "accepting", task_id: through[0] } });
    expect(readdirSync(join(w.data, "guard"))).toEqual([`${w.session}.json`, `${w.session}.mode`]);
  });
  it("a failed call never frees the question another call brought", async () => {
    for (let round = 0; round < 8; round += 1) {
      w.put({ state: "accepting", read_roots: [] });
      await Promise.all([postAccept(TASK, "question"), failAccept(TASK), failAccept(OTHER)]);
      expect(w.stateName()).toBe("question");
    }
  });
  it("a reader never meets a half written file", async () => {
    w.put({ state: "question" });
    const writers = Array.from({ length: 8 }, (_, index) =>
      hook(index % 2 ? "permission" : "stop", w.body(index % 2 ? "PermissionRequest" : "Stop", { tool_name: "Bash", tool_input: {} })));
    const readers = Array.from({ length: 8 }, () => pre("Bash"));
    await Promise.all(writers);
    for (const result of await Promise.all(readers)) expect(result.stdout).toContain("ReachPath question in progress");
  });
});

describe("hooks.json", () => {
  const { hooks } = JSON.parse(readFileSync(join(import.meta.dirname, "../../hooks/hooks.json"), "utf8"));
  it("guards every tool and blocks when the guard fails", () => {
    expect(hooks.PreToolUse).toEqual([
      { matcher: "*", hooks: [{ type: "command", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/dist/guard.mjs", "pre"], timeout: 5, onFailure: "block" }] },
    ]);
  });
  it("follows every tool that changes the state", () => {
    for (const event of ["PostToolUse", "PostToolUseFailure"]) {
      const matcher = new RegExp(hooks[event][0].matcher);
      for (const name of PLUGIN_TOOLS.filter((tool) => tool.startsWith("task_"))) expect(matcher.test(PREFIX + name), name).toBe(true);
    }
  });
  it("starts without a shell and names only subcommands that exist", async () => {
    const names = Object.values(hooks).flatMap((groups) => (groups as { hooks: { args: string[]; command: string }[] }[]).flatMap((group) => group.hooks));
    expect(names.map((entry) => entry.args[1])).toEqual(["start", "prompt", "pre", "post", "post-failure", "permission", "stop", "end"]);
    expect(names.every((entry) => entry.command === "node" && entry.args.length === 2)).toBe(true);
    for (const entry of names) expect((await hook(String(entry.args[1]), "{")).code).toBe(entry.args[1] === "pre" ? 2 : 1);
  });
});
