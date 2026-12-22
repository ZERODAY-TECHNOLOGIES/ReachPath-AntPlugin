import { request as httpRequest } from "node:http";
import { networkInterfaces } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LIMITS, RegisterResponse, TIMING, paths } from "../src/contract.ts";
import { Client, expectError, ulid } from "../tests/contract/client.ts";
import { registration } from "../tests/contract/suite.ts";
import { startControlServer } from "./control-server.ts";
import { type MockServer, startMockServer } from "./index.ts";

let server: MockServer;
beforeEach(async () => {
  server = await startMockServer();
});
afterEach(() => server.close());

async function openWindow() {
  const { control } = server;
  const organizationId = control.createOrganization().id;
  const owner = control.createPerson({ organizationId, name: "Robin" });
  const computer = control.createComputer({ personId: owner.id });
  const client = new Client(server.url, computer.key, ulid());
  const body = registration(client.instanceId ?? "");
  const reply = await client.call("POST", paths.instances(), { body });
  const sessionId = RegisterResponse.parse(reply.body).session_id;
  control.setSessionState(sessionId, "connected");
  const give = () => control.createTask({ sessionId, requestedBy: owner.id, kind: "task" });
  return { organizationId, owner, computer, client, sessionId, give };
}

describe("where it listens", () => {
  it("answers on 127.0.0.1 and nowhere else", async () => {
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const outside = Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .find((address) => address.family === "IPv4" && !address.internal);
    if (!outside) return;
    const { port } = new URL(server.url);
    const reached = await new Promise<boolean>((resolve) => {
      const attempt = httpRequest({ host: outside.address, port, timeout: 1_000 }, () => resolve(true));
      attempt.on("error", () => resolve(false));
      attempt.on("timeout", () => attempt.destroy());
      attempt.end();
    });
    expect(reached).toBe(false);
  });
});

describe("breaking things on purpose", () => {
  it("fails the next matching request, then recovers", async () => {
    const { client } = await openWindow();
    server.control.forceError({ method: "GET", path: "/tasks", status: 503, times: 2 });
    const statuses = [];
    // An error page is not JSON, so these are plain requests.
    for (let i = 0; i < 3; i += 1) {
      const headers = { Authorization: `Bearer ${client.key}`, "X-Plugin-Version": "0.1.0", "X-Instance": client.instanceId ?? "" };
      statuses.push((await fetch(`${server.url}/api/plugin/v1/tasks`, { headers })).status);
    }
    expect(statuses).toEqual([503, 503, 200]);
  });

  it("answers with a contract error and Retry-After", async () => {
    const { client } = await openWindow();
    server.control.forceError({ code: "slow_down", retryAfterSeconds: 7 });
    const reply = await client.call("GET", paths.tasks());
    expectError(reply, "slow_down");
    expect(reply.headers.get("Retry-After")).toBe("7");
  });

  it("loses the answer after the work is done, and the same key repeats it", async () => {
    const { client, give } = await openWindow();
    const task = give();
    await client.accept(task.id);
    server.control.forceError({ path: "/finish", drop: "after" });
    const idempotencyKey = ulid();
    await expect(client.finish(task.id, {}, { idempotencyKey })).rejects.toThrow();
    expect(server.control.getTask(task.id).state).toBe("done");
    expect(await client.finish(task.id, {}, { idempotencyKey })).toMatchObject({ status: 200, body: { state: "done" } });
  });

  it("cuts the connection before any work is done", async () => {
    const { client, give } = await openWindow();
    const task = give();
    server.control.forceError({ path: "/accept", drop: "before" });
    await expect(client.accept(task.id)).rejects.toThrow();
    expect(server.control.getTask(task.id).state).toBe("queued");
  });

  it("drops every open stream; the plugin can resume", async () => {
    const { client, give } = await openWindow();
    const stream = await client.openEvents();
    give();
    const seen = await stream.until("task.available");
    server.control.dropConnections();
    expect(await stream.next()).toBeUndefined();
    const missed = give();
    const resumed = await client.openEvents(seen.id);
    expect((await resumed.until("task.available")).data.task_id).toBe(missed.id);
    resumed.close();
  });

  it("asks for a newer plugin from now on", async () => {
    const { client } = await openWindow();
    server.control.setMinPlugin("0.2.0");
    expectError(await client.call("GET", paths.tasks()), "client_too_old");
  });
});

describe("what only the control sees", () => {
  it("lists the requests without the key", async () => {
    const { client } = await openWindow();
    await client.call("GET", paths.tasks());
    expect(server.control.requests.at(-1)).toEqual({
      method: "GET",
      path: "/api/plugin/v1/tasks",
      status: 200,
      idempotencyKey: undefined,
    });
    expect(JSON.stringify(server.control.requests)).not.toContain(client.key);
  });

  it("shows a window as offline after 90 seconds without a heartbeat", async () => {
    const { client, sessionId } = await openWindow();
    const online = () => server.control.getSession(sessionId).online;
    server.control.advanceClock(TIMING.offlineSeconds - 5);
    expect(online()).toBe(true);
    server.control.advanceClock(5);
    expect(online()).toBe(false);
    await client.heartbeat();
    expect(online()).toBe(true);
    await client.call("DELETE", paths.instance(client.instanceId ?? ""));
    expect(online()).toBe(false);
  });

  it("asks for approval again when the approved text was changed", async () => {
    const { client, owner, sessionId } = await openWindow();
    const { control } = server;
    const held = control.createTask({ sessionId, requestedBy: owner.id, kind: "question", tainted: true });
    control.approveTask(held.id, owner.id);
    control.changeTaskText(held.id, "Something else.");
    expectError(await client.accept(held.id), "needs_owner_approval");
    expect(control.getTask(held.id).state).toBe("pending_approval");
  });
});

describe("requests made in ReachPath", () => {
  it("decides between the queue and an approval", async () => {
    const { control } = server;
    const { organizationId, owner, sessionId } = await openWindow();
    const person = (level: "ask" | "with_approval" | "direct") => {
      const { id } = control.createPerson({ organizationId, name: "Sam" });
      control.createGrant({ sessionId, personId: id, level });
      return id;
    };
    const [ask, withApproval, direct] = [person("ask"), person("with_approval"), person("direct")];
    const stateFor = (requestedBy: string, kind: "question" | "task", extra = {}) => {
      const task = control.createTask({ sessionId, requestedBy, kind, ...extra });
      control.cancelTask(task.id, owner.id, "");
      return task.state;
    };
    control.configureSession(sessionId, { permissionMode: "default" });
    expect(stateFor(owner.id, "task")).toBe("queued");
    expect(stateFor(ask, "question")).toBe("queued");
    expect(() => stateFor(ask, "task")).toThrow("may not ask");
    expect(stateFor(withApproval, "task")).toBe("pending_approval");
    expect(stateFor(direct, "task")).toBe("queued");
    expect(stateFor(owner.id, "task", { tainted: true })).toBe("pending_approval");
    expect(stateFor(owner.id, "question", { typedByPerson: false })).toBe("pending_approval");
    for (const permissionMode of ["bypassPermissions", "unknown"] as const) {
      control.configureSession(sessionId, { permissionMode });
      expect(stateFor(direct, "task")).toBe("pending_approval");
      expect(stateFor(owner.id, "task")).toBe("queued");
      expect(stateFor(ask, "question")).toBe("queued");
    }
  });

  it("lets a direct colleague approve only what waits because of outside content", async () => {
    const { control } = server;
    const { organizationId, sessionId } = await openWindow();
    const { id } = control.createPerson({ organizationId, name: "Sam" });
    control.createGrant({ sessionId, personId: id, level: "direct" });
    const give = () => control.createTask({ sessionId, requestedBy: id, kind: "task", tainted: true });
    control.configureSession(sessionId, { permissionMode: "unknown" });
    expect(() => control.approveTask(give().id, id)).toThrow("may not approve");
    control.configureSession(sessionId, { permissionMode: "default" });
    const task = give();
    control.approveTask(task.id, id);
    expect(control.getTask(task.id).state).toBe("queued");
  });

  it("holds a window to 20 waiting tasks and an expiry between an hour and a week", async () => {
    const { give } = await openWindow();
    for (let i = 0; i < LIMITS.queuedTasksPerSession; i += 1) give();
    expect(give).toThrow("full");
    const other = await openWindow();
    const expiring = (expiresInSeconds: number) => () =>
      server.control.createTask({ sessionId: other.sessionId, requestedBy: other.owner.id, kind: "task", expiresInSeconds });
    expect(expiring(TIMING.taskExpiryMinSeconds - 1)).toThrow("expiry");
    expect(expiring(TIMING.taskExpiryMaxSeconds + 1)).toThrow("expiry");
  });

  it("gives access only inside the organization", async () => {
    const [mine, theirs] = [await openWindow(), await openWindow()];
    expect(() =>
      server.control.createGrant({ sessionId: mine.sessionId, personId: theirs.owner.id, level: "direct" }),
    ).toThrow("same organization");
  });
});

describe("the control over HTTP", () => {
  it("needs its own token, not a computer key", async () => {
    const { client } = await openWindow();
    const remote = await startControlServer(server.control);
    try {
      const post = (token: string | undefined, body: unknown) =>
        fetch(remote.url, {
          method: "POST",
          headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
      const call = { method: "createOrganization" };
      expect((await post(undefined, call)).status).toBe(401);
      expect((await post(client.key, call)).status).toBe(401);
      const created = await post(remote.token, call);
      expect(created.status).toBe(200);
      const { result } = (await created.json()) as { result: { id: string } };
      const person = await post(remote.token, {
        method: "createPerson",
        args: [{ organizationId: result.id, name: "Sam" }],
      });
      expect(await person.json()).toMatchObject({ result: { name: "Sam" } });
      expect(await (await post(remote.token, { method: "requests" })).json()).toHaveProperty("result");

      const wrong = await post(remote.token, { method: "getTask", args: [ulid()] });
      expect([wrong.status, await wrong.json()]).toEqual([400, { error: "no such task" }]);
      for (const method of ["authenticate", "constructor", "__proto__", "api"]) {
        const refused = await post(remote.token, { method });
        expect([refused.status, await refused.json()]).toEqual([400, { error: "no such method" }]);
      }
    } finally {
      await remote.close();
    }
  });

  it("is not reachable through the public contract", async () => {
    const { client } = await openWindow();
    for (const path of ["/control", "/../../../control", "/createTask"]) {
      expectError(await client.call("POST", path, { body: { method: "createOrganization" } }), "not_found");
    }
  });
});
