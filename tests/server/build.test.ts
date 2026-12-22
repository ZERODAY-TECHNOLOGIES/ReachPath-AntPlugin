import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { build } from "../../scripts/build.mjs";
import { MIN_CLAUDE_CODE, PLUGIN_VERSION } from "../../src/config.ts";
import { buildServer } from "./harness.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("build", () => {
  it("gives the same bytes each time", async () => {
    const [a, b] = await Promise.all([buildServer({ dev: false }), buildServer({ dev: false })]);
    expect(readFileSync(a!.file).equals(readFileSync(b!.file))).toBe(true);
    a!.remove();
    b!.remove();
  });
  it("fixes the address in the file", async () => {
    const built = await buildServer({ dev: false, url: "https://reachpath.test" });
    expect(readFileSync(built.file, "utf8")).toContain('"https://reachpath.test"');
    built.remove();
  });
  it.each(["http://reachpath.test", "https://reachpath.test/path", "https://user@reachpath.test", "reachpath.test"])(
    "refuses the address %s",
    async (url) => {
      await expect(build({ dev: false, url, out: "/nonexistent", only: ["server"] })).rejects.toThrow(/REACHPATH_BUILD_URL/);
    },
  );
});

describe("published files agree with each other", () => {
  it("has one version everywhere", () => {
    expect(JSON.parse(read("package.json")).version).toBe(PLUGIN_VERSION);
    expect(JSON.parse(read(".claude-plugin/plugin.json")).version).toBe(PLUGIN_VERSION);
    expect(read("README.md")).toContain(`Claude Code ${MIN_CLAUDE_CODE} or later`);
  });
  it("passes the key and the data folder to the server only", () => {
    const manifest = JSON.parse(read(".claude-plugin/plugin.json"));
    expect(manifest.mcpServers.reachpath).toEqual({
      command: "node",
      args: ["${CLAUDE_PLUGIN_ROOT}/dist/server.mjs"],
      env: { REACHPATH_KEY: "${user_config.computer_key}", REACHPATH_DATA: "${CLAUDE_PLUGIN_DATA}" },
    });
    expect(manifest.userConfig.computer_key).toMatchObject({ sensitive: true, required: true });
    expect(manifest.channels).toEqual([{ server: "reachpath", displayName: "ReachPath" }]);
  });
});
