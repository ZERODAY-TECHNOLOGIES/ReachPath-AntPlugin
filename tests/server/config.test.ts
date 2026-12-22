import { describe, expect, it, vi } from "vitest";
import { MIN_CLAUDE_CODE, claudeCodeVersion, isSupported, loadConfig } from "../../src/config.ts";

vi.stubGlobal("__REACHPATH_DEV__", true);

const key = "rpc_" + "A".repeat(43);
const env = { REACHPATH_KEY: key, REACHPATH_DATA: "/data", CLAUDE_PROJECT_DIR: "/work/demo", CLAUDE_CODE_SESSION_ID: "abc-1" };
const release = { baseUrl: "https://reachpath.test", dev: false };
const dev = { baseUrl: "", dev: true };

describe("config", () => {
  it("reads the key, the folders and the session", () => {
    const c = loadConfig(env, release, "/elsewhere");
    expect(c.problem).toBeNull();
    expect(c).toMatchObject({
      key,
      baseUrl: "https://reachpath.test",
      dataDir: "/data",
      projectDir: "/work/demo",
      sessionId: "abc-1",
    });
    expect(c.pluginVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("uses the current folder when Claude Code gives no project folder", () => {
    expect(loadConfig({ ...env, CLAUDE_PROJECT_DIR: undefined }, release, "/elsewhere").projectDir).toBe("/elsewhere");
  });

  it.each([
    ["no address", env, { baseUrl: "", dev: false }, /address/],
    ["plain http in a release build", env, { baseUrl: "http://reachpath.test", dev: false }, /address/],
    ["no key", { ...env, REACHPATH_KEY: undefined }, release, /key/],
    ["a key that was not filled in", { ...env, REACHPATH_KEY: "${user_config.computer_key}" }, release, /key/],
    ["no data folder", { ...env, REACHPATH_DATA: "" }, release, /data folder/],
  ])("reports a problem for %s", (_name, e, build, message) => {
    const c = loadConfig(e, build, "/x");
    expect(c.problem).toMatch(message);
    expect(c.baseUrl).toBeNull();
  });

  it("never puts the key value in the problem", () => {
    expect(loadConfig({ ...env, REACHPATH_KEY: "wrong-value" }, release, "/x").problem).not.toContain("wrong-value");
  });

  it("ignores the development address in a release build", () => {
    expect(loadConfig({ ...env, REACHPATH_DEV_URL: "http://127.0.0.1:1" }, release, "/x").baseUrl).toBe("https://reachpath.test");
    expect(loadConfig({ ...env, REACHPATH_DEV_URL: "http://127.0.0.1:1" }, { baseUrl: "", dev: false }, "/x").baseUrl).toBeNull();
  });

  it("accepts only 127.0.0.1 in a development build", () => {
    expect(loadConfig({ ...env, REACHPATH_DEV_URL: "http://127.0.0.1:4010" }, dev, "/x").baseUrl).toBe("http://127.0.0.1:4010");
    for (const url of [
      "http://localhost:4010",
      "http://127.0.0.1.example.test",
      "http://127.0.0.1@example.test/",
      "https://example.test",
      "http://[::1]:1",
      "nonsense",
      undefined,
    ]) {
      expect(loadConfig({ ...env, REACHPATH_DEV_URL: url }, dev, "/x").baseUrl, String(url)).toBeNull();
    }
  });

  it("speeds up waiting only in a development build", () => {
    expect(
      loadConfig({ ...env, REACHPATH_DEV_TIME_SCALE: "0.01", REACHPATH_DEV_URL: "http://127.0.0.1:1" }, dev, "/x").timeScale,
    ).toBe(0.01);
    expect(loadConfig({ ...env, REACHPATH_DEV_TIME_SCALE: "0.01" }, release, "/x").timeScale).toBe(1);
  });

  it("knows which Claude Code versions are supported", () => {
    expect(MIN_CLAUDE_CODE).toBe("2.1.295");
    expect(claudeCodeVersion({ name: "claude-code", version: "2.1.355" })).toBe("2.1.355");
    expect(claudeCodeVersion({ name: "other", version: "9.9.9" })).toBe("unknown");
    expect(isSupported("2.1.295")).toBe(true);
    expect(isSupported("2.2.0")).toBe(true);
    expect(isSupported("10.0.0")).toBe(true);
    expect(isSupported("2.1.294")).toBe(false);
    expect(isSupported("2.0.999")).toBe(false);
    expect(isSupported("unknown")).toBe(false);
  });
});
