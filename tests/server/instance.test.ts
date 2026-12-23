import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "../../src/api.ts";
import { Ulid } from "../../src/contract.ts";
import { createInstance, identifyProject, type InstanceOptions, ulid } from "../../src/instance.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rp instance "));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ulid", () => {
  it("is valid, new each time, and sorts by time", () => {
    expect(Ulid.safeParse(ulid()).success).toBe(true);
    expect(ulid()).not.toBe(ulid());
    expect(ulid(1000) < ulid(2000)).toBe(true);
  });
});

describe("identifyProject", () => {
  it("sends the folder name and a code that hides the path", () => {
    const project = join(dir, "Demo Project");
    mkdirSync(project);
    const a = identifyProject(join(dir, "data"), project);
    expect(a.name).toBe("Demo Project");
    expect(a.ref).toMatch(/^[0-9a-f]{64}$/);
    expect(identifyProject(join(dir, "data"), project)).toEqual(a);
    expect(identifyProject(join(dir, "other data"), project).ref).not.toBe(a.ref);
  });
  it.skipIf(process.platform === "win32")("gives the same code through a link, and keeps the secret private", () => {
    const project = join(dir, "real");
    mkdirSync(project);
    symlinkSync(project, join(dir, "link"));
    const data = join(dir, "data");
    expect(identifyProject(data, join(dir, "link")).ref).toBe(identifyProject(data, project).ref);
    expect(statSync(join(data, "project-secret")).mode & 0o077).toBe(0);
    expect(readFileSync(join(data, "project-secret"), "utf8")).toMatch(/^[0-9a-f]{64}$/);
  });
});

const registered = {
  session_id: ulid(),
  session_state: "pending_owner",
  session_name: "Demo",
  heartbeat_seconds: 30,
  min_plugin: "0.1.0",
};
function setup(post: (path: string, body: any) => Promise<unknown>, changed: Partial<InstanceOptions> = {}) {
  const calls: Array<{ path: string; body: any }> = [];
  const states: string[] = [];
  const controller = new AbortController();
  const logged: string[] = [];
  const instance = createInstance({
    id: ulid(),
    api: {
      post: async (path: string, body: unknown) => {
        calls.push({ path, body });
        return post(path, body);
      },
    } as any,
    details: {
      project_ref: "a".repeat(64),
      project_name: "Demo",
      computer_name: "LAPTOP",
      client: { plugin: "0.1.0", claude_code: "2.1.355", os: "linux" },
    },
    status: () => ({ active_task_id: null, waiting_in_window: true, permission_mode: "plan" as const }),
    onState: (s) => states.push(s),
    timeScale: 0.001,
    signal: controller.signal,
    log: (event, fields) => logged.push(`${event} ${fields?.code ?? ""}`),
    ...changed,
  });
  return { instance, calls, states, logged, stop: () => controller.abort() };
}
const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
};

describe("instance", () => {
  it("registers, then sends heartbeats with the status of the window", async () => {
    const s = setup(async (path) => (path === "/instances" ? registered : undefined));
    s.instance.start();
    await s.instance.ready();
    await until(() => s.calls.length >= 3);
    s.stop();
    expect(s.calls[0]!.body).toMatchObject({ instance_id: s.instance.id, project_name: "Demo", channel: "unknown" });
    expect(s.calls[1]).toEqual({
      path: `/instances/${s.instance.id}/heartbeat`,
      body: { active_task_id: null, waiting_in_window: true, permission_mode: "plan" },
    });
    expect(s.states).toEqual(["pending_owner"]);
  });

  it("tells a waiting tool when ReachPath cannot be reached, and keeps trying", async () => {
    let attempts = 0;
    const s = setup(async (path) => {
      if (path !== "/instances") return undefined;
      if (++attempts < 3) throw new ApiError("unavailable", "down");
      return registered;
    });
    s.instance.start();
    await expect(s.instance.ready()).rejects.toMatchObject({ code: "unavailable" });
    await until(() => attempts === 3);
    await s.instance.ready();
    s.stop();
  });

  it("sends a heartbeat that did not arrive again after five seconds, with the status of that moment", async () => {
    let task = 0;
    let beats = 0;
    const sent: Array<{ at: number; task: string | null }> = [];
    const s = setup(
      async (path, body) => {
        if (path === "/instances") return { ...registered, heartbeat_seconds: 60 };
        sent.push({ at: Date.now(), task: body.active_task_id });
        if (++beats === 2 || beats === 3) throw new ApiError("unavailable", "down");
      },
      { status: () => ({ active_task_id: `task ${++task}`, waiting_in_window: true, permission_mode: "plan" }), timeScale: 0.01 },
    );
    s.instance.start();
    await until(() => sent.length >= 5);
    s.stop();
    const waits = sent.slice(1).map((one, i) => one.at - sent[i]!.at);
    // 60 and 5 seconds, a hundred times faster. The first, the two after a failure, and the one after it went well.
    expect(waits[0]).toBeGreaterThan(500);
    expect(waits[1]).toBeLessThan(400);
    expect(waits[2]).toBeLessThan(400);
    expect(waits[3]).toBeGreaterThan(500);
    expect(sent.map((one) => one.task)).toEqual(["task 1", "task 2", "task 3", "task 4", "task 5"]);
  });

  it("does not hurry after a heartbeat that ReachPath refused", async () => {
    const s = setup(
      async (path) => {
        if (path === "/instances") return { ...registered, heartbeat_seconds: 60 };
        throw new ApiError("slow_down", "slower");
      },
      { timeScale: 0.01 },
    );
    s.instance.start();
    await until(() => s.calls.length === 2);
    await new Promise((r) => setTimeout(r, 300));
    s.stop();
    expect(s.calls).toHaveLength(2);
  });

  it("logs a refused heartbeat by its code, and goes on", async () => {
    const s = setup(async (path) => {
      if (path === "/instances") return registered;
      throw new ApiError("invalid", "The text of a refusal.");
    });
    s.instance.start();
    await until(() => s.calls.length >= 4);
    s.stop();
    expect(s.logged.filter((line) => line === "heartbeat_failed invalid").length).toBeGreaterThanOrEqual(2);
    expect(s.logged.join()).not.toContain("refusal");
  });

  it("stops when the key no longer works and says so", async () => {
    const s = setup(async () => {
      throw new ApiError("key_invalid", "gone");
    });
    s.instance.start();
    await expect(s.instance.ready()).rejects.toMatchObject({ code: "key_invalid" });
    await new Promise((r) => setTimeout(r, 80));
    expect(s.calls).toHaveLength(1);
    s.stop();
  });

  it("registers again when the server no longer knows the instance", async () => {
    let known = true;
    const s = setup(async (path) => {
      if (path === "/instances") {
        known = true;
        return registered;
      }
      if (known) {
        known = false;
        throw new ApiError("not_found", "x");
      }
      return undefined;
    });
    s.instance.start();
    await until(() => s.calls.filter((c) => c.path === "/instances").length >= 2);
    s.stop();
  });
});
