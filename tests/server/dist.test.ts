// The files people install are the committed ones, so these tests run dist/ itself.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Folder, makeFolder, NODE, start } from "./harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
let folder: Folder;
beforeEach(() => {
  folder = makeFolder();
});
afterEach(() => folder.remove());

describe("dist", () => {
  it("has every file the manifest and the hooks start", () => {
    const text = readFileSync(`${root}.claude-plugin/plugin.json`, "utf8") + readFileSync(`${root}hooks/hooks.json`, "utf8");
    const files = new Set([...text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)/g)].map((match) => match[1] as string));
    expect([...files].sort()).toEqual(["dist/guard.mjs", "dist/server.mjs"]);
    for (const file of files) expect(existsSync(root + file), file).toBe(true);
  });

  it("has a server that starts and answers", async () => {
    const window = await start({ file: `${root}dist/server.mjs`, folder });
    expect((await window.client.listTools()).tools.length).toBeGreaterThanOrEqual(9);
    // Either answer is right: which one depends on whether this build has an address.
    expect(await window.call("task_accept", { task_id: "not-an-id" })).toMatchObject({ code: expect.stringMatching(/^(not_configured|invalid)$/) });
    await window.close();
  });

  it("has a guard that blocks nothing when no question is in progress", () => {
    const guard = (command: string, event: string, tool_name: string, tool_input: object, extra: object = {}) =>
      spawnSync(NODE, [`${root}dist/guard.mjs`, command], {
        encoding: "utf8",
        input: JSON.stringify({ session_id: "s1", cwd: folder.project, permission_mode: "default", hook_event_name: event, tool_name, tool_input, ...extra }),
        env: { PATH: process.env.PATH, CLAUDE_PLUGIN_DATA: folder.data, CLAUDE_PROJECT_DIR: folder.project },
      });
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
