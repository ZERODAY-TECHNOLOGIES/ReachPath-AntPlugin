import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, type TestContext } from "vitest";
import {
  AcceptResponse,
  AnswersResponse,
  type CompanyRecord,
  CompanyRecord as CompanyRecordSchema,
  CrmSearchResponse,
  type GrantLevel,
  FEATURE_PROJECTS,
  HEADERS,
  LIMITS,
  type PermissionMode,
  type Person,
  ProjectTaskRecord,
  ProjectTasksResponse,
  QuestionResponse,
  type RegisterRequest,
  RegisterResponse,
  type SessionState,
  TIMING,
  TaskListResponse,
  TaskStateResponse,
  UploadResponse,
  paths,
} from "../../src/contract.ts";
import type { ContractAdapter, ContractTarget, NewProject, NewProjectTask, NewTask } from "./adapter.ts";
import { Client, expectError, ulid } from "./client.ts";

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const bytes = (value: string) => new TextEncoder().encode(value);

export function registration(instanceId: string, extra: Partial<RegisterRequest> = {}): RegisterRequest {
  return {
    instance_id: instanceId,
    project_ref: sha256(ulid()),
    project_name: "demo-project",
    computer_name: "demo-computer",
    client: { plugin: "0.1.0", claude_code: "2.1.355", os: "linux" },
    channel: "unknown",
    ...extra,
  };
}

interface Window {
  organizationId: string;
  owner: Person;
  computerId: string;
  key: string;
  sessionId: string;
  projectRef: string;
  /** The first instance of the window. */
  client: Client;
  /** Starts one more instance on the same project. */
  another(): Promise<Client>;
}

/**
 * The same requests against any server that claims to speak the contract.
 * Every test makes its own organization, so nothing has to be cleaned up.
 */
export function contractSuite(name: string, open: () => Promise<ContractTarget>): void {
  describe(`contract: ${name}`, () => {
    let target: ContractTarget;
    let adapter: ContractAdapter;

    beforeAll(async () => {
      target = await open();
      adapter = target.adapter;
    });
    afterAll(async () => {
      await target?.close();
    });

    async function openWindow(
      options: { state?: SessionState; organizationId?: string; permissionMode?: PermissionMode | null; readRoots?: string[] } = {},
    ): Promise<Window> {
      const organizationId = options.organizationId ?? (await adapter.createOrganization()).id;
      const owner = await adapter.createPerson({ organizationId, name: "Robin" });
      const computer = await adapter.createComputer({ personId: owner.id });
      const projectRef = sha256(ulid());
      let sessionId = "";
      const start = async () => {
        const client = new Client(target.baseUrl, computer.key, ulid());
        const body = registration(client.instanceId ?? "", { project_ref: projectRef });
        const reply = await client.call("POST", paths.instances(), { body });
        expect(reply.status).toBe(200);
        sessionId = RegisterResponse.parse(reply.body).session_id;
        return client;
      };
      const client = await start();
      await adapter.configureSession(sessionId, { readRoots: options.readRoots ?? ["docs"] });
      const { permissionMode = "default" } = options;
      if (permissionMode !== null) expect((await client.heartbeat(null, false, permissionMode)).status).toBe(204);
      const state = options.state ?? "connected";
      if (state !== "pending_owner") await adapter.setSessionState(sessionId, state);
      return { organizationId, owner, computerId: computer.id, key: computer.key, sessionId, projectRef, client, another: start };
    }

    async function colleague(window: Window, level: GrantLevel, expiresInSeconds?: number) {
      const person = await adapter.createPerson({ organizationId: window.organizationId, name: "Sam" });
      const grant = await adapter.createGrant({
        sessionId: window.sessionId,
        personId: person.id,
        level,
        ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
      });
      return { person, grantId: grant.id };
    }

    const give = (window: Window, extra: Partial<NewTask> = {}) =>
      adapter.createTask({ sessionId: window.sessionId, requestedBy: window.owner.id, kind: "task", ...extra });

    async function running(window: Window, extra: Partial<NewTask> = {}, client = window.client): Promise<string> {
      const task = await give(window, extra);
      expect((await client.accept(task.id)).status).toBe(200);
      return task.id;
    }

    async function advance(context: TestContext, seconds: number): Promise<void> {
      if (!adapter.advanceClock) return context.skip("the server's clock cannot be moved");
      await adapter.advanceClock(seconds);
    }

    const list = async (client: Client) => TaskListResponse.parse((await client.call("GET", paths.tasks())).body).tasks;

    const stateOf = async (taskId: string) => (await adapter.getTask(taskId)).state;

    // -----------------------------------------------------------------------

    describe("key, version and headers", () => {
      it("refuses a missing, malformed or unknown key", async () => {
        const window = await openWindow();
        const unknown = new Client(target.baseUrl, `rpc_${"A".repeat(43)}`, window.client.instanceId);
        expectError(await unknown.call("GET", paths.tasks()), "key_invalid");
        const get = (value: string | null) =>
          window.client.call("GET", paths.tasks(), { headers: { [HEADERS.authorization]: value } });
        expectError(await get(null), "key_invalid");
        expectError(await get("Bearer nonsense"), "key_invalid");
        expectError(await get(`Basic ${window.key}`), "key_invalid");
      });

      it("refuses a revoked key at the next request, on every kind of route", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        await adapter.revokeComputer(window.computerId);
        expectError(await window.client.call("GET", paths.tasks()), "key_invalid");
        expectError(await window.client.heartbeat(taskId), "key_invalid");
        expectError(await window.client.finish(taskId), "key_invalid");
        expectError(await window.client.events(), "key_invalid");
        expect(await stateOf(taskId)).toBe("running");
      });

      it("never repeats the key in an error", async () => {
        const window = await openWindow();
        await adapter.revokeComputer(window.computerId);
        const reply = await window.client.call("GET", paths.tasks());
        expect(JSON.stringify(reply.body)).not.toContain(window.key);
      });

      it("asks an old plugin to update", async () => {
        const window = await openWindow();
        const headers = { [HEADERS.pluginVersion]: "0.0.0" };
        const reply = await window.client.call("GET", paths.tasks(), { headers });
        expectError(reply, "client_too_old");
        expect(reply.body).toEqual({
          error: { code: "client_too_old", message: "Update the ReachPath plugin to continue." },
        });
        const body = registration(ulid());
        expectError(await window.client.call("POST", paths.instances(), { body, headers: { ...headers, [HEADERS.instance]: null } }), "client_too_old");
      });

      it("needs the version, the instance and, for writes, the idempotency key", async () => {
        const window = await openWindow();
        const task = await give(window);
        const without = (header: string) => window.client.call("GET", paths.tasks(), { headers: { [header]: null } });
        expectError(await without(HEADERS.pluginVersion), "invalid");
        expectError(await without(HEADERS.instance), "invalid");
        expectError(await window.client.accept(task.id, "default", { idempotencyKey: null }), "invalid");
        expect(await stateOf(task.id)).toBe("queued");
      });

      it("answers an unknown path with not_found", async () => {
        const window = await openWindow();
        expectError(await window.client.call("GET", "/nothing/here"), "not_found");
      });

      it("slows down a computer after its limit, and says for how long", async () => {
        const window = await openWindow();
        const replies = await Promise.all(
          Array.from({ length: LIMITS.requestsPerMinute + 1 }, () => window.client.call("GET", paths.tasks())),
        );
        const refused = replies.filter((reply) => reply.status === 429);
        expect(refused.length).toBeGreaterThanOrEqual(1);
        for (const reply of refused) {
          expectError(reply, "slow_down");
          expect(Number(reply.headers.get(HEADERS.retryAfter))).toBeGreaterThanOrEqual(1);
          expect(Number(reply.headers.get(HEADERS.retryAfter))).toBeLessThanOrEqual(60);
        }
        const other = await openWindow();
        expect((await other.client.call("GET", paths.tasks())).status).toBe(200);
      });
    });

    describe("windows and instances", () => {
      it("starts a new window unconfirmed, with nothing open to it", async () => {
        const window = await openWindow({ state: "pending_owner" });
        const someTask = ulid();
        expectError(await window.client.call("GET", paths.tasks()), "session_not_connected");
        expectError(await window.client.accept(someTask), "session_not_connected");
        expectError(await window.client.finish(someTask), "session_not_connected");
        expectError(await window.client.call("GET", `${paths.crmSearch()}?q=demo`), "session_not_connected");
        expectError(await window.client.call("GET", paths.crmCompany(ulid())), "session_not_connected");
      });

      it.each(["ignored", "disconnected"] as const)("closes everything again when the window is %s", async (state) => {
        const window = await openWindow();
        const task = await give(window);
        await adapter.setSessionState(window.sessionId, state);
        expectError(await window.client.call("GET", paths.tasks()), "session_not_connected");
        expectError(await window.client.accept(task.id), "session_not_connected");
        expect(await stateOf(task.id)).toBe("queued");
      });

      it("tells the plugin the state, the name and the heartbeat interval", async () => {
        const window = await openWindow({ state: "pending_owner" });
        const body = registration(ulid(), { project_ref: window.projectRef });
        const fresh = new Client(target.baseUrl, window.key, body.instance_id);
        const first = RegisterResponse.parse((await fresh.call("POST", paths.instances(), { body })).body);
        expect(first).toMatchObject({
          session_id: window.sessionId,
          session_state: "pending_owner",
          session_name: "demo-project",
          heartbeat_seconds: TIMING.heartbeatSeconds,
        });
        await adapter.setSessionState(window.sessionId, "connected");
        const again = RegisterResponse.parse((await fresh.call("POST", paths.instances(), { body })).body);
        expect(again).toMatchObject({ session_id: window.sessionId, session_state: "connected" });
      });

      it("keeps one window per project and computer, and a different one elsewhere", async () => {
        const window = await openWindow();
        const register = async (key: string, projectRef: string) => {
          const body = registration(ulid(), { project_ref: projectRef });
          const reply = await new Client(target.baseUrl, key, body.instance_id).call("POST", paths.instances(), { body });
          return RegisterResponse.parse(reply.body);
        };
        expect((await register(window.key, window.projectRef)).session_id).toBe(window.sessionId);
        expect((await register(window.key, sha256("another project"))).session_id).not.toBe(window.sessionId);
        const second = await adapter.createComputer({ personId: window.owner.id });
        const elsewhere = await register(second.key, window.projectRef);
        expect(elsewhere.session_id).not.toBe(window.sessionId);
        expect(elsewhere.session_state).toBe("pending_owner");
      });

      it("refuses fields that are not in the contract, such as the full path", async () => {
        const window = await openWindow();
        const body = { ...registration(ulid()), project_path: "somewhere" };
        const client = new Client(target.baseUrl, window.key, body.instance_id);
        expectError(await client.call("POST", paths.instances(), { body }), "invalid");
      });

      it("accepts heartbeats and closing in any state", async () => {
        const window = await openWindow({ state: "pending_owner" });
        const beat = await window.client.heartbeat();
        expect([beat.status, beat.body]).toEqual([204, undefined]);
        const path = paths.instance(window.client.instanceId ?? "");
        expect((await window.client.call("DELETE", path)).status).toBe(204);
        expect((await window.client.call("DELETE", path)).status).toBe(204);
      });

      it("does not know a closed instance", async () => {
        const window = await openWindow();
        await window.client.call("DELETE", paths.instance(window.client.instanceId ?? ""));
        expectError(await window.client.call("GET", paths.tasks()), "not_found");
        expectError(await window.client.heartbeat(), "not_found");
      });

      it("refuses an instance header that disagrees with the body or the path", async () => {
        const window = await openWindow();
        const second = await window.another();
        const task = await give(window);
        const body = { instance_id: second.instanceId, permission_mode: "default" };
        expectError(await window.client.call("POST", paths.accept(task.id), { body }), "invalid");
        const beat = { active_task_id: null, waiting_in_window: false, permission_mode: "default" };
        expectError(await window.client.call("POST", paths.heartbeat(second.instanceId ?? ""), { body: beat }), "invalid");
      });
    });

    describe("one person's key and another person's things", () => {
      it.each(["another organization", "the same organization"])("sees nothing from %s", async (where) => {
        const mine = await openWindow();
        const theirs = await openWindow(where === "the same organization" ? { organizationId: mine.organizationId } : {});
        const queued = await give(theirs);
        const taken = await running(theirs);
        const company = await adapter.createCompany({
          organizationId: theirs.organizationId,
          name: "Hidden Harbor",
          visibleTo: [theirs.owner.id],
        });
        const missing = ulid();

        expect(await list(mine.client)).toEqual([]);

        const attempts: Array<(id: string) => Promise<{ status: number; body: unknown }>> = [
          (id) => mine.client.accept(id),
          (id) => mine.client.finish(id),
          (id) => mine.client.call("POST", paths.progress(id), { body: { note: "Working." } }),
          (id) => mine.client.call("POST", paths.questions(id), { body: { question: "Which one?" } }),
          (id) => mine.client.call("GET", paths.answers(id)),
          (id) => mine.client.upload(id, "a.txt", bytes("a"), sha256("a")),
          (id) => mine.client.call("POST", paths.release(id), { body: { reason: "" } }),
          (id) => mine.client.heartbeat(id),
        ];
        for (const attempt of attempts) {
          const absent = await attempt(missing);
          expectError({ ...absent, headers: new Headers() }, "not_found");
          for (const id of [queued.id, taken]) expect((await attempt(id)).body).toEqual(absent.body);
        }

        const absent = await mine.client.call("GET", paths.crmCompany(missing));
        const hidden = await mine.client.call("GET", paths.crmCompany(company.id));
        expectError(hidden, "not_found");
        expect(hidden.body).toEqual(absent.body);
        const found = await mine.client.call("GET", `${paths.crmSearch()}?q=harbor`);
        expect(CrmSearchResponse.parse(found.body).companies).toEqual([]);

        expect([await stateOf(queued.id), await stateOf(taken)]).toEqual(["queued", "running"]);
      });

      it("cannot act as, close or listen to another person's instance", async () => {
        const mine = await openWindow();
        const theirs = await openWindow({ organizationId: mine.organizationId });
        const theirInstance = theirs.client.instanceId ?? "";
        const posing = new Client(target.baseUrl, mine.key, theirInstance);
        expectError(await posing.call("GET", paths.tasks()), "not_found");
        expectError(await posing.heartbeat(), "not_found");
        expectError(await posing.call("DELETE", paths.instance(theirInstance)), "not_found");
        expectError(await posing.events(), "not_found");
        expectError(await mine.client.events({ instanceId: theirInstance }), "not_found");
        const body = registration(theirInstance);
        expectError(await posing.call("POST", paths.instances(), { body }), "not_found");
        expect((await theirs.client.heartbeat()).status).toBe(204);
      });

      it("does not mix two windows of the same person", async () => {
        const window = await openWindow();
        const body = registration(ulid());
        const other = new Client(target.baseUrl, window.key, body.instance_id);
        const { session_id } = RegisterResponse.parse((await other.call("POST", paths.instances(), { body })).body);
        await adapter.setSessionState(session_id, "connected");
        const task = await give(window);
        expect(await list(other)).toEqual([]);
        expectError(await other.accept(task.id), "not_found");
      });
    });

    describe("listing and accepting", () => {
      it("lists what waits, without its text", async () => {
        const window = await openWindow();
        const { person } = await colleague(window, "ask");
        const task = await give(window, {
          kind: "question",
          requestedBy: person.id,
          title: "Retry policy",
          text: "Where is the retry policy set?",
        });
        const reply = await window.client.call("GET", paths.tasks());
        expect(reply.status).toBe(200);
        const [only, ...rest] = TaskListResponse.parse(reply.body).tasks;
        expect(rest).toEqual([]);
        expect(only).toMatchObject({ id: task.id, kind: "question", title: "Retry policy", requested_by: person });
        expect(JSON.stringify(reply.body)).not.toContain("Where is the retry policy set?");
      });

      it("hands over the exact text, with its hash and the folders that may be read", async () => {
        const window = await openWindow({ readRoots: ["docs", "src"] });
        const text = "Where is the retry policy set?\nInclude “quotes” and ünïcode.";
        const task = await give(window, {
          kind: "question",
          title: "Retry policy",
          text,
          source: { type: "person", label: "Robin" },
          expected: "A short answer.",
        });
        const reply = await window.client.accept(task.id);
        expect(reply.status).toBe(200);
        const accepted = AcceptResponse.parse(reply.body);
        expect(accepted).toMatchObject({
          id: task.id,
          kind: "question",
          title: "Retry policy",
          text,
          text_sha256: sha256(text),
          requested_by: window.owner,
          source: { type: "person", label: "Robin" },
          expected: "A short answer.",
          read_roots: ["docs", "src"],
          lease_seconds: TIMING.leaseSeconds,
        });
        expect(await stateOf(task.id)).toBe("running");
        expect(await list(window.client)).toEqual([]);
      });

      it("returns the same thing when the same instance accepts twice", async () => {
        const window = await openWindow();
        const task = await give(window);
        const first = await window.client.accept(task.id);
        const second = await window.client.accept(task.id);
        expect(second.status).toBe(200);
        expect(second.body).toEqual(first.body);
      });

      it("tells another instance the task is taken", async () => {
        const window = await openWindow();
        const second = await window.another();
        const taskId = await running(window);
        const reply = await second.accept(taskId);
        expectError(reply, "task_taken");
        expect(reply.body).toEqual({
          error: { code: "task_taken", message: "Already taken by another window." },
        });
        expectError(await second.finish(taskId), "task_taken");
        expectError(await second.call("POST", paths.progress(taskId), { body: { note: "Mine." } }), "task_taken");
        expectError(await second.call("GET", paths.answers(taskId)), "task_taken");
        expect(await stateOf(taskId)).toBe("running");
      });

      it("lets exactly one of many instances win when they accept at once", async () => {
        const window = await openWindow();
        const clients = [window.client];
        for (let i = 0; i < 5; i += 1) clients.push(await window.another());
        for (let round = 0; round < 5; round += 1) {
          const task = await give(window);
          const replies = await Promise.all(clients.map((client) => client.accept(task.id)));
          const winners = replies.filter((reply) => reply.status === 200);
          expect(winners).toHaveLength(1);
          for (const reply of replies) if (reply.status !== 200) expectError(reply, "task_taken");
          const winner = clients[replies.findIndex((reply) => reply.status === 200)];
          expect((await winner?.finish(task.id))?.status).toBe(200);
        }
      });

      it("lets a window work on one task at a time", async () => {
        const window = await openWindow();
        const second = await window.another();
        const first = await running(window);
        const next = await give(window);
        for (const client of [window.client, second]) {
          const reply = await client.accept(next.id);
          expectError(reply, "window_busy");
          expect(reply.body).toEqual({
            error: {
              code: "window_busy",
              message: "This window is already working on another task. Finish or release it first.",
            },
          });
        }
        expectError(await second.accept(first), "task_taken");
        expect(await stateOf(next.id)).toBe("queued");
        await window.client.finish(first);
        expect((await second.accept(next.id)).status).toBe(200);
      });

      it("refuses a permission mode it does not know", async () => {
        const window = await openWindow();
        const task = await give(window);
        expectError(await window.client.accept(task.id, "everything"), "invalid");
        expect(await stateOf(task.id)).toBe("queued");
      });
    });

    describe("approval", () => {
      it.each(["bypassPermissions", "unknown"])("holds a colleague's task for the owner in %s", async (mode) => {
        const window = await openWindow();
        const { person } = await colleague(window, "direct");
        const task = await give(window, { requestedBy: person.id });
        expect(task.state).toBe("queued");
        expectError(await window.client.accept(task.id, mode), "needs_owner_approval");
        expect(await stateOf(task.id)).toBe("pending_approval");
        expect(await list(window.client)).toEqual([]);
        expectError(await window.client.accept(task.id, "default"), "needs_owner_approval");
        await adapter.approveTask(task.id, window.owner.id);
        expect((await window.client.accept(task.id, mode)).status).toBe(200);
      });

      it("does not hold the owner's own task, nor a question", async () => {
        const window = await openWindow();
        const { person } = await colleague(window, "ask");
        const own = await give(window);
        expect((await window.client.accept(own.id, "bypassPermissions")).status).toBe(200);
        await window.client.finish(own.id);
        const question = await give(window, { kind: "question", requestedBy: person.id });
        expect((await window.client.accept(question.id, "bypassPermissions")).status).toBe(200);
      });

      it("keeps a task shaped by outside content away until a person approves it", async () => {
        const window = await openWindow();
        const task = await give(window, { kind: "question", source: { type: "email", label: "Email from a customer" } });
        expect(task.state).toBe("pending_approval");
        expect(await list(window.client)).toEqual([]);
        expectError(await window.client.accept(task.id), "needs_owner_approval");
        await adapter.approveTask(task.id, window.owner.id);
        const accepted = AcceptResponse.parse((await window.client.accept(task.id)).body);
        expect(accepted.source).toEqual({ type: "email", label: "Email from a customer" });
      });
    });

    describe("the permission mode a window reports", () => {
      const ask = async (window: Window, requestedBy: string) => {
        const task = await give(window, { requestedBy });
        await adapter.cancelTask(task.id, window.owner.id, "");
        return task.state;
      };

      it("lets a colleague's first direct task through once a safe mode was reported", async () => {
        const window = await openWindow({ permissionMode: null });
        const { person } = await colleague(window, "direct");
        expect(await ask(window, person.id)).toBe("pending_approval");
        await window.client.heartbeat(null, false, "default");
        const task = await give(window, { requestedBy: person.id });
        expect(task.state).toBe("queued");
        expect((await list(window.client)).map(({ id }) => id)).toEqual([task.id]);
      });

      it("follows the newest report, whichever instance or request it came with", async () => {
        const window = await openWindow({ permissionMode: "acceptEdits" });
        const second = await window.another();
        const { person } = await colleague(window, "direct");
        expect(await ask(window, person.id)).toBe("queued");
        await second.heartbeat(null, false, "bypassPermissions");
        expect(await ask(window, person.id)).toBe("pending_approval");
        await window.client.heartbeat(null, false, "plan");
        expect(await ask(window, person.id)).toBe("queued");
        await window.client.heartbeat(null, false, "unknown");
        expect(await ask(window, person.id)).toBe("pending_approval");
        const own = await give(window);
        await window.client.accept(own.id, "default");
        await window.client.finish(own.id);
        expect(await ask(window, person.id)).toBe("queued");
      });

      it("does not take a mode from a late copy of an earlier heartbeat", async () => {
        const window = await openWindow({ permissionMode: null });
        const { person } = await colleague(window, "direct");
        const idempotencyKey = ulid();
        await window.client.heartbeat(null, false, "default", { idempotencyKey });
        await window.client.heartbeat(null, false, "bypassPermissions");
        await window.client.heartbeat(null, false, "default", { idempotencyKey });
        expect(await ask(window, person.id)).toBe("pending_approval");
      });

      it("counts an old report as unknown", async (context) => {
        const window = await openWindow();
        const { person } = await colleague(window, "direct");
        await advance(context, TIMING.permissionModeSeconds - 5);
        expect(await ask(window, person.id)).toBe("queued");
        await advance(context, 5);
        expect(await ask(window, person.id)).toBe("pending_approval");
        await window.client.heartbeat();
        expect(await ask(window, person.id)).toBe("queued");
      });

      it("still checks the mode at accept, after a safe report", async () => {
        const window = await openWindow();
        const { person } = await colleague(window, "direct");
        const task = await give(window, { requestedBy: person.id });
        expect(task.state).toBe("queued");
        expectError(await window.client.accept(task.id, "bypassPermissions"), "needs_owner_approval");
      });

      it("refuses a heartbeat without a mode or with one it does not know", async () => {
        const window = await openWindow();
        const path = paths.heartbeat(window.client.instanceId ?? "");
        const body = { active_task_id: null, waiting_in_window: false };
        expectError(await window.client.call("POST", path, { body }), "invalid");
        expectError(await window.client.heartbeat(null, false, "everything"), "invalid");
      });
    });

    describe("access of the person who asked", () => {
      it("refuses the next accept after access is revoked during an open event stream", async () => {
        const window = await openWindow();
        const { person, grantId } = await colleague(window, "direct");
        const stream = await window.client.openEvents();
        try {
          const first = await give(window, { requestedBy: person.id });
          expect((await stream.until("task.available")).data).toEqual({
            task_id: first.id,
            kind: "task",
            requested_by: person,
          });
          await adapter.revokeGrant(grantId);
          expectError(await window.client.accept(first.id), "access_revoked");
          expect(await stateOf(first.id)).toBe("queued");
          expect(await list(window.client)).toEqual([]);
          const own = await give(window);
          expect((await stream.until("task.available")).data.task_id).toBe(own.id);
        } finally {
          stream.close();
        }
      });

      it("checks the access again on every request about a running task", async () => {
        const window = await openWindow();
        const { person, grantId } = await colleague(window, "direct");
        const taskId = await running(window, { requestedBy: person.id });
        await adapter.revokeGrant(grantId);
        expectError(await window.client.accept(taskId), "access_revoked");
        expectError(await window.client.call("POST", paths.progress(taskId), { body: { note: "Still on it." } }), "access_revoked");
        expectError(await window.client.call("POST", paths.questions(taskId), { body: { question: "Which?" } }), "access_revoked");
        expectError(await window.client.call("GET", paths.answers(taskId)), "access_revoked");
        expectError(await window.client.upload(taskId, "a.txt", bytes("a"), sha256("a")), "access_revoked");
        expectError(await window.client.finish(taskId), "access_revoked");
        expect((await adapter.getTask(taskId)).answer).toBeNull();
        const released = await window.client.call("POST", paths.release(taskId), { body: { reason: "Access ended." } });
        expect(TaskStateResponse.parse(released.body)).toEqual({ state: "declined" });
      });

      it("ends access when it expires", async (context) => {
        const window = await openWindow();
        const { person } = await colleague(window, "direct", 60);
        const task = await give(window, { requestedBy: person.id });
        await advance(context, 61);
        expectError(await window.client.accept(task.id), "access_revoked");
      });
    });

    describe("working on a task", () => {
      it("records progress", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const note = "Reading the configuration.";
        const reply = await window.client.call("POST", paths.progress(taskId), { body: { note } });
        expect([reply.status, reply.body]).toEqual([204, undefined]);
        expect((await adapter.getTask(taskId)).progress).toEqual([note]);
      });

      it("refuses reports about a task that was not accepted", async () => {
        const window = await openWindow();
        const task = await give(window);
        expectError(await window.client.call("POST", paths.progress(task.id), { body: { note: "Early." } }), "invalid");
        expectError(await window.client.finish(task.id), "invalid");
        expect(await stateOf(task.id)).toBe("queued");
      });

      it("asks the requester, announces the answer and returns it", async () => {
        const window = await openWindow();
        const { person } = await colleague(window, "direct");
        const taskId = await running(window, { requestedBy: person.id });
        const stream = await window.client.openEvents();
        try {
          const asked = await window.client.call("POST", paths.questions(taskId), { body: { question: "Which region?" } });
          expect(asked.status).toBe(201);
          const { question_id } = QuestionResponse.parse(asked.body);
          expect(await stateOf(taskId)).toBe("waiting_for_requester");
          expect(AnswersResponse.parse((await window.client.call("GET", paths.answers(taskId))).body)).toEqual({ answers: [] });
          await adapter.answerQuestion(question_id, person.id, "Europe.");
          expect((await stream.until("task.answered")).data).toEqual({ task_id: taskId, question_id });
          expect(await stateOf(taskId)).toBe("running");
          expect(AnswersResponse.parse((await window.client.call("GET", paths.answers(taskId))).body)).toEqual({
            answers: [{ question_id, text: "Europe.", answered_by: person }],
          });
        } finally {
          stream.close();
        }
      });

      it("shows that the window waits for a person, and that it no longer does", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        await window.client.heartbeat(taskId, true);
        expect(await stateOf(taskId)).toBe("waiting_in_window");
        await window.client.heartbeat(taskId, false);
        expect(await stateOf(taskId)).toBe("running");
      });

      it.each(["done", "failed", "declined"] as const)("finishes as %s", async (outcome) => {
        const window = await openWindow();
        const taskId = await running(window);
        const reply = await window.client.finish(taskId, { outcome, answer: "It is in the settings." });
        expect(reply.status).toBe(200);
        expect(TaskStateResponse.parse(reply.body)).toEqual({ state: outcome });
        expect(await adapter.getTask(taskId)).toMatchObject({ state: outcome, outcome, answer: "It is in the settings." });
      });

      it("can finish while an answer or a permission is still awaited", async () => {
        const window = await openWindow();
        const asked = await running(window);
        await window.client.call("POST", paths.questions(asked), { body: { question: "Which region?" } });
        expect((await window.client.finish(asked, { outcome: "failed" })).body).toEqual({ state: "failed" });
        const waiting = await running(window);
        await window.client.heartbeat(waiting, true);
        expect((await window.client.finish(waiting)).body).toEqual({ state: "done" });
      });

      it("returns a released question to the queue, for any instance", async () => {
        const window = await openWindow();
        const second = await window.another();
        const taskId = await running(window, { kind: "question" });
        const reply = await window.client.call("POST", paths.release(taskId), { body: { reason: "Busy." } });
        expect(reply.status).toBe(200);
        expect(TaskStateResponse.parse(reply.body)).toEqual({ state: "queued" });
        expect((await list(second)).map((task) => task.id)).toEqual([taskId]);
        expect((await second.accept(taskId)).status).toBe(200);
      });

      it("closes a released task as declined", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const reply = await window.client.call("POST", paths.release(taskId), { body: { reason: "" } });
        expect(TaskStateResponse.parse(reply.body)).toEqual({ state: "declined" });
        expectError(await window.client.accept(taskId), "task_closed");
      });

      it("announces a cancellation and refuses what comes after it", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const stream = await window.client.openEvents();
        try {
          await adapter.cancelTask(taskId, window.owner.id, "No longer needed.");
          expect((await stream.until("task.cancelled")).data).toEqual({ task_id: taskId, reason: "No longer needed." });
          expectError(await window.client.finish(taskId), "task_closed");
          expectError(await window.client.call("POST", paths.progress(taskId), { body: { note: "Too late." } }), "task_closed");
          expect((await window.client.heartbeat(taskId)).status).toBe(204);
          expect(await adapter.getTask(taskId)).toMatchObject({ state: "cancelled", answer: null });
        } finally {
          stream.close();
        }
      });
    });

    describe("idempotency", () => {
      it("does nothing when finish is repeated with the same key", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const idempotencyKey = ulid();
        const first = await window.client.finish(taskId, { answer: "First." }, { idempotencyKey });
        for (let i = 0; i < 3; i += 1) {
          const again = await window.client.finish(taskId, { answer: "First." }, { idempotencyKey });
          expect([again.status, again.body]).toEqual([first.status, first.body]);
        }
        expect(await adapter.getTask(taskId)).toMatchObject({ state: "done", answer: "First." });
        expectError(await window.client.finish(taskId, { answer: "Second." }), "task_closed");
        expect((await adapter.getTask(taskId)).answer).toBe("First.");
      });

      it("refuses a key that was used for something else", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const idempotencyKey = ulid();
        await window.client.call("POST", paths.progress(taskId), { body: { note: "One." }, idempotencyKey });
        expectError(await window.client.call("POST", paths.progress(taskId), { body: { note: "Two." }, idempotencyKey }), "invalid");
        expectError(await window.client.finish(taskId, {}, { idempotencyKey }), "invalid");
        expect(await stateOf(taskId)).toBe("running");
      });

      it("keeps the keys of two computers apart", async () => {
        const idempotencyKey = ulid();
        for (const window of [await openWindow(), await openWindow()]) {
          const taskId = await running(window);
          expect((await window.client.finish(taskId, {}, { idempotencyKey })).status).toBe(200);
          expect(await stateOf(taskId)).toBe("done");
        }
      });

      it("asks and uploads once for repeated requests, also when they arrive together", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const questionKey = ulid();
        const ask = () =>
          window.client.call("POST", paths.questions(taskId), { body: { question: "Which?" }, idempotencyKey: questionKey });
        const asked = await Promise.all([ask(), ask(), ask()]);
        expect(new Set(asked.map((reply) => JSON.stringify([reply.status, reply.body]))).size).toBe(1);
        expect((await adapter.getTask(taskId)).questions).toHaveLength(1);

        const fileKey = ulid();
        const upload = () => window.client.upload(taskId, "a.txt", bytes("a"), sha256("a"), { idempotencyKey: fileKey });
        const [one, two] = [await upload(), await upload()];
        expect(one.status).toBe(201);
        expect(two.body).toEqual(one.body);
      });

      it("a late copy of an accept does not take a released question again", async () => {
        const window = await openWindow();
        const task = await give(window, { kind: "question" });
        const idempotencyKey = ulid();
        await window.client.accept(task.id, "default", { idempotencyKey });
        await window.client.call("POST", paths.release(task.id), { body: { reason: "" } });
        await window.client.accept(task.id, "default", { idempotencyKey });
        expect(await stateOf(task.id)).toBe("queued");
      });

      it("does not keep an error: the same key works once the reason is gone", async () => {
        const window = await openWindow();
        const { person } = await colleague(window, "direct");
        const task = await give(window, { requestedBy: person.id });
        const idempotencyKey = ulid();
        expectError(await window.client.accept(task.id, "bypassPermissions", { idempotencyKey }), "needs_owner_approval");
        await adapter.approveTask(task.id, window.owner.id);
        expect((await window.client.accept(task.id, "bypassPermissions", { idempotencyKey })).status).toBe(200);
      });
    });

    describe("time", () => {
      it("interrupts a task whose window stops beating, and never starts it again", async (context) => {
        const window = await openWindow();
        const taskId = await running(window);
        await advance(context, TIMING.leaseSeconds + 1);
        expect(await stateOf(taskId)).toBe("interrupted");
        expect(await list(window.client)).toEqual([]);
        expectError(await window.client.accept(taskId), "task_closed");
        expectError(await window.client.finish(taskId), "task_closed");
        const second = await window.another();
        expectError(await second.accept(taskId), "task_closed");
      });

      it("keeps the lease only for the task the heartbeat names", async (context) => {
        const window = await openWindow();
        const taskId = await running(window);
        for (let i = 0; i < 4; i += 1) {
          await advance(context, TIMING.heartbeatSeconds);
          expect((await window.client.heartbeat(taskId)).status).toBe(204);
        }
        expect(await stateOf(taskId)).toBe("running");
        for (let i = 0; i < 4; i += 1) {
          await advance(context, TIMING.heartbeatSeconds);
          await window.client.heartbeat(null);
        }
        expect(await stateOf(taskId)).toBe("interrupted");
      });

      it("does not let another instance keep the lease", async (context) => {
        const window = await openWindow();
        const second = await window.another();
        const taskId = await running(window);
        for (let i = 0; i < 4; i += 1) {
          await advance(context, TIMING.heartbeatSeconds);
          await second.heartbeat(taskId);
        }
        expect(await stateOf(taskId)).toBe("interrupted");
      });

      it("expires a task nobody took", async (context) => {
        const window = await openWindow();
        const task = await give(window, { expiresInSeconds: TIMING.taskExpiryMinSeconds });
        await advance(context, TIMING.taskExpiryMinSeconds + 1);
        expect(await list(window.client)).toEqual([]);
        expectError(await window.client.accept(task.id), "task_expired");
        expect(await stateOf(task.id)).toBe("expired");
      });
    });

    describe("events", () => {
      it("opens an event stream and announces only to the right window", async () => {
        const [mine, theirs] = [await openWindow(), await openWindow()];
        const stream = await mine.client.openEvents();
        try {
          expect(stream.response.headers.get("content-type")).toMatch(/^text\/event-stream/);
          await give(theirs);
          const task = await give(mine);
          const next = await stream.until("task.available");
          expect(next.data).toEqual({ task_id: task.id, kind: "task", requested_by: mine.owner });
          expect(next.id).toBeTruthy();
        } finally {
          stream.close();
        }
      });

      it("tells an unconfirmed window when it is connected, and later when it is not", async () => {
        const window = await openWindow({ state: "pending_owner" });
        const stream = await window.client.openEvents();
        try {
          await adapter.setSessionState(window.sessionId, "connected");
          expect((await stream.until("session.changed")).data).toEqual({ session_state: "connected" });
          await adapter.setSessionState(window.sessionId, "disconnected");
          expect((await stream.until("session.changed")).data).toEqual({ session_state: "disconnected" });
        } finally {
          stream.close();
        }
      });

      it("resumes after Last-Event-ID without losing or repeating anything", async () => {
        const window = await openWindow();
        const first = await window.client.openEvents();
        const one = await give(window);
        const seen = await first.until("task.available");
        expect(seen.data.task_id).toBe(one.id);
        first.close();
        const two = await give(window);
        const three = await give(window);
        const second = await window.client.openEvents(seen.id);
        try {
          expect((await second.until("task.available")).data.task_id).toBe(two.id);
          expect((await second.until("task.available")).data.task_id).toBe(three.id);
        } finally {
          second.close();
        }
      });

      it("ends the stream when the key is revoked", async () => {
        const window = await openWindow();
        const stream = await window.client.openEvents();
        await adapter.revokeComputer(window.computerId);
        let next = await stream.next();
        while (next) next = await stream.next();
        expect(next).toBeUndefined();
        expectError(await window.client.events(), "key_invalid");
      });

      it("sends a ping when nothing else happens", async (context) => {
        const window = await openWindow();
        const stream = await window.client.openEvents();
        try {
          await advance(context, TIMING.pingSeconds);
          expect((await stream.until("ping")).id).toBeUndefined();
        } finally {
          stream.close();
        }
      });
    });

    describe("files", () => {
      it("stores a file and attaches it to the answer", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const uploaded = await window.client.upload(taskId, "final report.pdf", bytes("content"), sha256("content"));
        expect(uploaded.status).toBe(201);
        const { file_id } = UploadResponse.parse(uploaded.body);
        expect((await window.client.finish(taskId, { file_ids: [file_id] })).status).toBe(200);
        expect((await adapter.getTask(taskId)).fileIds).toEqual([file_id]);
      });

      it("refuses a wrong hash, a path instead of a name and an unexpected field", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        expectError(await window.client.upload(taskId, "a.txt", bytes("a"), sha256("b")), "invalid");
        expectError(await window.client.upload(taskId, "docs/a.txt", bytes("a"), sha256("a")), "invalid");
        const form = new FormData();
        form.set("name", "a.txt");
        form.set("sha256", sha256("a"));
        expectError(await window.client.call("POST", paths.files(taskId), { form }), "invalid");
        form.set("file", new Blob(["a"]), "a.txt");
        form.set("path", "somewhere");
        expectError(await window.client.call("POST", paths.files(taskId), { form }), "invalid");
      });

      it("takes a file at the limit and refuses a larger one", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const full = new Uint8Array(LIMITS.fileBytes);
        expect((await window.client.upload(taskId, "full.bin", full, sha256(full))).status).toBe(201);
        const over = new Uint8Array(LIMITS.fileBytes + 1);
        expectError(await window.client.upload(taskId, "over.bin", over, sha256(over)), "too_large");
      });

      it("refuses one file too many", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        for (let i = 0; i < LIMITS.filesPerTask; i += 1) {
          expect((await window.client.upload(taskId, `${i}.txt`, bytes("a"), sha256("a"))).status).toBe(201);
        }
        expectError(await window.client.upload(taskId, "last.txt", bytes("a"), sha256("a")), "too_large");
      });

      it("refuses an answer with a file from elsewhere", async () => {
        const [mine, theirs] = [await openWindow(), await openWindow()];
        const taskId = await running(mine);
        const uploaded = await theirs.client.upload(await running(theirs), "a.txt", bytes("a"), sha256("a"));
        const { file_id } = UploadResponse.parse(uploaded.body);
        const foreign = await mine.client.finish(taskId, { file_ids: [file_id] });
        const missing = await mine.client.finish(taskId, { file_ids: [ulid()] });
        expectError(foreign, "invalid");
        expect(foreign.body).toEqual(missing.body);
        expect(await stateOf(taskId)).toBe("running");
      });
    });

    describe("sizes and shapes", () => {
      it("takes an answer at the limit and refuses a longer one", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const answer = "ü".repeat(LIMITS.answerChars);
        expectError(await window.client.finish(taskId, { answer: `${answer}ü` }), "too_large");
        expect((await window.client.finish(taskId, { answer })).status).toBe(200);
        expect((await adapter.getTask(taskId)).answer).toBe(answer);
      });

      it("refuses a body that is too large before reading it as JSON", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const reply = await window.client.call("POST", paths.finish(taskId), { body: "x".repeat(LIMITS.jsonBodyBytes + 1) });
        expectError(reply, "too_large");
      });

      it("refuses broken JSON, missing fields and texts over their limit", async () => {
        const window = await openWindow();
        const taskId = await running(window);
        const progress = (body: unknown) => window.client.call("POST", paths.progress(taskId), { body });
        for (const body of ["{", "[]", "null", {}, { note: "" }, { note: "n".repeat(LIMITS.noteChars + 1) }]) {
          expectError(await progress(body), "invalid");
        }
        const question = "q".repeat(LIMITS.questionChars + 1);
        expectError(await window.client.call("POST", paths.questions(taskId), { body: { question } }), "invalid");
        const reason = "r".repeat(LIMITS.releaseReasonChars + 1);
        expectError(await window.client.call("POST", paths.release(taskId), { body: { reason } }), "invalid");
        expect(await stateOf(taskId)).toBe("running");
      });
    });

    describe("CRM", () => {
      const search = async (window: Window, query: string) => {
        const reply = await window.client.call("GET", `${paths.crmSearch()}?${query}`);
        expect(reply.status).toBe(200);
        return CrmSearchResponse.parse(reply.body).companies.map((company) => company.name);
      };
      const record = async (window: Window, id: string): Promise<CompanyRecord> => {
        const reply = await window.client.call("GET", paths.crmCompany(id));
        expect(reply.status).toBe(200);
        return CompanyRecordSchema.parse(reply.body);
      };

      it("finds the owner's companies and returns their record", async () => {
        const window = await openWindow();
        const { organizationId } = window;
        const created = await adapter.createCompany({ organizationId, name: "Blue Kite", country: "NL", status: "customer" });
        await adapter.createCompany({ organizationId, name: "Green Boat" });
        const reply = await window.client.call("GET", `${paths.crmSearch()}?q=kite&limit=5`);
        expect(CrmSearchResponse.parse(reply.body)).toEqual({
          companies: [{ id: created.id, name: "Blue Kite", country: "NL", status: "customer" }],
        });
        expect(await record(window, created.id)).toMatchObject({ id: created.id, name: "Blue Kite", threads: [] });
      });

      it("respects the limits of the search", async () => {
        const window = await openWindow();
        for (let i = 0; i < 4; i += 1) {
          await adapter.createCompany({ organizationId: window.organizationId, name: `Kite ${i}` });
        }
        expect(await search(window, "q=kite&limit=3")).toHaveLength(3);
        expect(await search(window, "q=kite")).toHaveLength(4);
        for (const query of ["q=k", "", "q=kite&limit=0", "q=kite&limit=21", "q=kite&limit=x", `q=${"k".repeat(201)}`]) {
          expectError(await window.client.call("GET", `${paths.crmSearch()}?${query}`), "invalid");
        }
      });

      it("leaves out the threads the owner may not see", async () => {
        const window = await openWindow();
        const { id } = await adapter.createCompany({
          organizationId: window.organizationId,
          name: "Blue Kite",
          threads: [{ subject: "Open" }, { subject: "Private", visibleTo: [] }],
        });
        const found = await record(window, id);
        expect(found.threads.map((thread) => thread.subject)).toEqual(["Open"]);
        expect(JSON.stringify(found)).not.toContain("Private");
      });

      it("shows only what both people may see while a colleague's task is active", async () => {
        const window = await openWindow();
        const second = await window.another();
        const { organizationId, owner } = window;
        const { person } = await colleague(window, "direct");
        const make = (name: string, visibleTo: string[]) => adapter.createCompany({ organizationId, name, visibleTo });
        const ownerOnly = await make("Kite of the owner", [owner.id]);
        await make("Kite of the colleague", [person.id]);
        const shared = await adapter.createCompany({
          organizationId,
          name: "Kite of both",
          visibleTo: [owner.id, person.id],
          threads: [{ subject: "Shared" }, { subject: "Only the owner", visibleTo: [owner.id] }],
        });

        expect(await search(window, "q=kite")).toEqual(["Kite of both", "Kite of the owner"]);

        const taskId = await running(window, { requestedBy: person.id });
        expect(await search(window, "q=kite")).toEqual(["Kite of both"]);
        expectError(await window.client.call("GET", paths.crmCompany(ownerOnly.id)), "not_found");
        expect((await record(window, shared.id)).threads.map((thread) => thread.subject)).toEqual(["Shared"]);
        // Another instance of the same window is not a way around it.
        expectError(await second.call("GET", paths.crmCompany(ownerOnly.id)), "not_found");
        await window.client.heartbeat(taskId, true);
        expect(await search(window, "q=kite")).toEqual(["Kite of both"]);

        await window.client.heartbeat(taskId, false);
        await window.client.finish(taskId);
        expect(await search(window, "q=kite")).toEqual(["Kite of both", "Kite of the owner"]);
      });
    });

    // -----------------------------------------------------------------------

    describe("tasks of projects", () => {
      const project = async (window: Window, extra: Partial<NewProject> = {}) =>
        (await adapter.createProject({ organizationId: window.organizationId, startedBy: window.owner.id, name: "Demo project", ...extra })).id;
      const add = async (window: Window, projectId: string, title: string, extra: Partial<NewProjectTask> = {}) =>
        (await adapter.createProjectTask({ projectId, title, responsibleId: window.owner.id, ...extra })).id;
      const read = (window: Window, id: string) => window.client.call("GET", paths.projectTask(id));
      const listed = async (window: Window, query = "") => {
        const reply = await window.client.call("GET", `${paths.projectTasks()}${query}`);
        expect(reply.status).toBe(200);
        return ProjectTasksResponse.parse(reply.body);
      };
      const titles = async (window: Window) => (await listed(window)).tasks.map((task) => task.title);

      it("announces them when a window registers", async () => {
        const window = await openWindow();
        const reply = await window.client.call("POST", paths.instances(), {
          body: registration(window.client.instanceId ?? "", { project_ref: window.projectRef }),
        });
        expect(RegisterResponse.parse(reply.body).features).toContain(FEATURE_PROJECTS);
      });

      it("lists the owner's open tasks by due date, and only those", async () => {
        const window = await openWindow();
        const { person } = await colleague(window, "ask");
        const open = await project(window);
        const first = await add(window, open, "Without a date", { state: "doing", fromOutside: true });
        const later = await add(window, open, "Later", { startsOn: "2031-01-06", dueOn: "2031-01-10", needs: [first] });
        await add(window, open, "Sooner", { dueOn: "2031-01-03", state: "to_check", blockedReason: "No answer yet." });
        await add(window, open, "Of a colleague", { responsibleId: person.id });
        await add(window, open, "Finished", { state: "done" });
        await add(window, open, "Dropped", { state: "dropped", stateReason: "Not needed." });
        const paused = await project(window, { name: "Paused project", state: "on_hold" });
        await add(window, paused, "In a paused project", { dueOn: "2031-01-20" });
        for (const state of ["done", "cancelled"] as const) await add(window, await project(window, { state }), "In a closed project");

        const { total, today, tasks } = await listed(window);
        expect(tasks.map((task) => task.title)).toEqual(["Sooner", "Later", "In a paused project", "Without a date"]);
        expect(total).toBe(4);
        expect(Math.abs(Date.parse(today) - Date.now())).toBeLessThan(2 * 24 * 60 * 60 * 1000);
        expect(tasks[0]).toMatchObject({ state: "to_check", is_blocked: true, waits_for: 0, from_outside: false });
        expect(tasks[1]).toEqual({
          id: later, title: "Later", state: "todo", starts_on: "2031-01-06", due_on: "2031-01-10", is_blocked: false, waits_for: 1,
          from_outside: false, project: { id: open, name: "Demo project", state: "active" },
        });
        expect(tasks[2]?.project).toEqual({ id: paused, name: "Paused project", state: "on_hold" });
        expect(tasks[3]).toMatchObject({ from_outside: true, due_on: null });

        const two = await listed(window, "?limit=2");
        expect([two.total, two.tasks.map((task) => task.title)]).toEqual([4, ["Sooner", "Later"]]);
      });

      it("refuses a query that is not in the contract", async () => {
        const window = await openWindow();
        for (const query of ["limit=0", "limit=101", "limit=x", "limit=1.5", "person=me"]) {
          expectError(await window.client.call("GET", `${paths.projectTasks()}?${query}`), "invalid");
        }
      });

      it("reads one with everything needed to work on it", async () => {
        const window = await openWindow();
        const projectId = await project(window, {
          startsOn: "2030-12-02", deadline: "2031-02-05", brief: "# Brief\n\nWhat we want.", files: [{ path: "projects/demo/brief-notes.md", bytes: 12 }],
        });
        const before = await add(window, projectId, "Read it first", { state: "done" });
        const id = await add(window, projectId, "Write the section", {
          description: "- [ ] per key\n- [ ] per address", doneWhen: "Every point is answered.", state: "doing", workingDays: 5,
          startsOn: "2031-01-06", dueOn: "2031-01-10", dueIsFixed: true, blockedReason: "No answer yet.", origin: "requirement", fromOutside: true,
          stage: { name: "Offer", goal: "A complete offer.", doneWhen: "It was sent." }, needs: [before], files: [{ path: "projects/demo/spec.pdf", bytes: 4_821 }],
        });
        const reply = await read(window, id);
        expect(reply.status).toBe(200);
        const record = ProjectTaskRecord.parse(reply.body);
        expect(record).toEqual({
          id, title: "Write the section", state: "doing", state_reason: null, description: "- [ ] per key\n- [ ] per address",
          done_when: "Every point is answered.", working_days: 5, starts_on: "2031-01-06", due_on: "2031-01-10", due_is_fixed: true,
          blocked_reason: "No answer yet.", responsible: { id: window.owner.id, name: window.owner.name }, origin: "requirement", from_outside: true,
          stage: { name: "Offer", goal: "A complete offer.", done_when: "It was sent." },
          waits_for: [{ id: before, title: "Read it first", state: "done" }],
          files: [
            { id: expect.any(String), path: "projects/demo/spec.pdf", bytes: 4_821, is_of_task: true },
            { id: expect.any(String), path: "projects/demo/brief-notes.md", bytes: 12, is_of_task: false },
          ],
          project: {
            id: projectId, name: "Demo project", state: "active", began_from: "scratch", starts_on: "2030-12-02", deadline: "2031-02-05",
            brief: { text: "# Brief\n\nWhat we want.", is_whole: true, from_outside: false },
          },
        });
      });

      it("reads any task of a project the owner sees, with nothing invented where nothing was written", async () => {
        const window = await openWindow();
        const id = await add(window, await project(window, { state: "done" }), "Of nobody", { responsibleId: undefined, state: "dropped", stateReason: "Not needed." } as object);
        const record = ProjectTaskRecord.parse((await read(window, id)).body);
        expect(record).toMatchObject({
          state: "dropped", state_reason: "Not needed.", description: null, done_when: null, working_days: null, starts_on: null, due_on: null,
          due_is_fixed: false, blocked_reason: null, responsible: null, waits_for: [], files: [],
          project: { state: "done", starts_on: null, deadline: null, brief: null },
        });
      });

      it("sends the start of a long brief, and says so", async () => {
        const window = await openWindow();
        const id = await add(window, await project(window, { brief: "b".repeat(LIMITS.projectTextChars + 5) }), "Any");
        const { brief } = ProjectTaskRecord.parse((await read(window, id)).body).project;
        expect(brief).toEqual({ text: "b".repeat(LIMITS.projectTextChars), is_whole: false, from_outside: false });
      });

      it.each(["another organization", "the same organization"])("answers for a draft from %s as if it did not exist", async (where) => {
        const mine = await openWindow();
        const theirs = await openWindow(where === "the same organization" ? { organizationId: mine.organizationId } : {});
        const draft = await add(theirs, await project(theirs, { state: "draft" }), "Hidden harbor", { responsibleId: theirs.owner.id });
        const absent = await read(mine, ulid());
        expectError(absent, "not_found");
        const hidden = await read(mine, draft);
        expect([hidden.status, hidden.body]).toEqual([absent.status, absent.body]);
        expect(await titles(mine)).toEqual([]);
        if (where === "another organization") {
          const open = await add(theirs, await project(theirs), "Of another organization");
          expect((await read(mine, open)).body).toEqual(absent.body);
        }
        expectError(await read(mine, "not-an-id"), "not_found");
      });

      it("shows the owner's draft only in a window nobody else can use", async () => {
        const window = await openWindow();
        const id = await add(window, await project(window, { state: "draft" }), "My idea", { dueOn: "2031-01-03" });
        await add(window, await project(window), "Of everybody");
        expect(await titles(window)).toEqual(["My idea", "Of everybody"]);
        expect(ProjectTaskRecord.parse((await read(window, id)).body).project.state).toBe("draft");

        const { person, grantId } = await colleague(window, "ask");
        expect(await titles(window)).toEqual(["Of everybody"]);
        expectError(await read(window, id), "not_found");

        const question = await running(window, { requestedBy: person.id, kind: "question" });
        expect(await titles(window)).toEqual(["Of everybody"]);
        // Access that ended does not end what is already being answered.
        await adapter.revokeGrant(grantId);
        expectError(await read(window, id), "not_found");
        await window.client.call("POST", paths.release(question), { body: { reason: "" } });
        expect(await titles(window)).toEqual(["My idea", "Of everybody"]);
      });

      it("needs a connected window and a key that works", async () => {
        const window = await openWindow({ state: "pending_owner" });
        const id = await add(window, await project(window), "Any");
        const requests = [paths.projectTasks(), paths.projectTask(id)];
        for (const path of requests) expectError(await window.client.call("GET", path), "session_not_connected");
        await adapter.setSessionState(window.sessionId, "connected");
        for (const path of requests) expect((await window.client.call("GET", path)).status).toBe(200);
        await adapter.revokeComputer(window.computerId);
        for (const path of requests) expectError(await window.client.call("GET", path), "key_invalid");
      });

      it("only reads", async () => {
        const window = await openWindow();
        const path = paths.projectTask(await add(window, await project(window), "Any"));
        for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
          expect((await window.client.call(method, path, { body: { state: "done" } })).status).toBeGreaterThanOrEqual(400);
        }
        expect(ProjectTaskRecord.parse((await window.client.call("GET", path)).body).state).toBe("todo");
      });
    });
  });
}

