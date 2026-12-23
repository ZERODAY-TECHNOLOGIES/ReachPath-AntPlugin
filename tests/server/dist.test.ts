// The files people install are the committed ones, so these tests run dist/ itself.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Folder, makeFolder, NODE, start } from "./harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
let folder: Folder;
beforeEach(() => {
  folder = makeFolder();
});
afterEach(() => folder.remove());

const common = (event: string) => ({ session_id: "s1", cwd: folder.project, permission_mode: "default", hook_event_name: event });
const runDist = (word: string, input: string, data = folder.data) =>
  spawnSync(NODE, [`${root}dist/guard.mjs`, word], {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH, CLAUDE_PLUGIN_DATA: data, CLAUDE_PROJECT_DIR: folder.project },
  });

describe("dist", () => {
  it("has every file the manifest and the hooks start", () => {
    const text = readFileSync(`${root}.claude-plugin/plugin.json`, "utf8") + readFileSync(`${root}hooks/hooks.json`, "utf8");
    const files = new Set([...text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)/g)].map((match) => match[1] as string));
    expect([...files].sort()).toEqual(["dist/guard.mjs", "dist/server.mjs"]);
    for (const file of files) expect(existsSync(root + file), file).toBe(true);
  });

  it("has a server that starts and answers", async () => {
    const window = await start({ file: `${root}dist/server.mjs`, folder });
    const tools = (await window.client.listTools()).tools.map(({ name }) => name);
    expect(tools).toEqual(expect.arrayContaining(["tasks_list", "task_accept", "crm_get", "project_tasks_list", "project_task_get"]));
    // What the commands tell Claude to call is there.
    for (const skill of ["tasks", "stop", "projects"]) {
      const text = readFileSync(`${root}skills/${skill}/SKILL.md`, "utf8");
      expect(text, skill).toMatch(/^---\r?\nname: \w+\r?\n[^]*\ndisable-model-invocation: true\r?\n/);
      const named = [...text.matchAll(/`((?:tasks?|crm|project)_[a-z_]+)`/g)].map((match) => match[1]);
      expect(named.length, skill).toBeGreaterThan(0);
      for (const name of named) expect(tools, skill).toContain(name);
    }
    // Either answer is right: which one depends on whether this build has an address.
    expect(await window.call("task_accept", { task_id: "not-an-id" })).toMatchObject({ code: expect.stringMatching(/^(not_configured|invalid)$/) });
    await window.close();
  });

  // The two must never be published out of step: a guard that does not know its word would block every prompt.
  it("has a guard that knows every word the hooks start it with", () => {
    const { hooks } = JSON.parse(readFileSync(`${root}hooks/hooks.json`, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ args: string[] }> }>>;
    };
    const words = Object.entries(hooks).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks.map((hook) => [event, hook.args[1]!])));
    expect(words.length).toBeGreaterThanOrEqual(8);
    for (const [event, word] of words) {
      const input = JSON.stringify({ ...common(event!), tool_name: "Read", tool_input: {}, source: "startup", reason: "other" });
      expect(runDist(word!, input), `${event} ${word}`).toMatchObject({ status: 0, stdout: "", stderr: "" });
    }
  });

  it("has a prompt hook that never blocks a prompt", () => {
    const file = `${folder.root}/a-file`;
    writeFileSync(file, "");
    const input = JSON.stringify({ ...common("UserPromptSubmit"), prompt: "Hello" });
    for (const [text, data] of [[input, file], [input, `${file}/below`], [input, ""], ["", folder.data], ["{", folder.data], ["{}", folder.data]] as const) {
      const { status, stdout } = runDist("prompt", text, data);
      // Only 2, or an answer on stdout, can stop a prompt.
      expect([0, 1], `${text} ${data}`).toContain(status);
      expect(stdout).toBe("");
    }
  });

  // As when hooks.json is newer than the guard. Before a tool, onFailure in hooks.json turns every failure into a refusal.
  it("fails without blocking for a word it does not know", () => {
    expect(runDist("something-new", JSON.stringify(common("UserPromptSubmit")))).toMatchObject({ status: 1, stdout: "" });
    const { hooks } = JSON.parse(readFileSync(`${root}hooks/hooks.json`, "utf8"));
    expect(hooks.PreToolUse).toMatchObject([{ matcher: "*", hooks: [{ onFailure: "block" }] }]);
  });

  it("has a guard that blocks nothing when no question is in progress", () => {
    const guard = (command: string, event: string, tool_name: string, tool_input: object, extra: object = {}) =>
      runDist(command, JSON.stringify({ ...common(event), tool_name, tool_input, ...extra }));
    const free = { status: 0, stdout: "", stderr: "" };
    const bash = () => guard("pre", "PreToolUse", "Bash", { command: "ls" });
    expect(bash()).toMatchObject(free);
    expect(guard("pre", "PreToolUse", "Write", { file_path: "a", content: "b" })).toMatchObject(free);

    // A server without an address refuses the task, and the window is free again.
    const accept = "mcp__plugin_reachpath_reachpath__task_accept";
    const input = { task_id: "01JFABC0000000000000000000" };
    const refused = { tool_use_id: "t1", error: JSON.stringify({ ok: false, code: "not_configured", message: "x" }) };
    expect(guard("pre", "PreToolUse", accept, input, { tool_use_id: "t1" })).toMatchObject(free);
    expect(bash().stdout).toContain("deny");
    expect(guard("post-failure", "PostToolUseFailure", accept, input, refused)).toMatchObject({ status: 0 });
    expect(bash()).toMatchObject(free);
  });
});
