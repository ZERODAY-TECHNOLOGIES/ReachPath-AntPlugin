import { describe, expect, it } from "vitest";
import { ApiError, createApi, retryDelayMs } from "../../src/api.ts";
import { TaskListResponse } from "../../src/contract.ts";

const key = "rpc_" + "A".repeat(43);
const instanceId = "01JFABC0000000000000000001";

type Step = Response | Error | (() => Response);
function setup(steps: Step[]) {
  const calls: Array<{ url: string; init: RequestInit & { headers: Record<string, string> } }> = [];
  const waits: number[] = [];
  const lines: string[] = [];
  const api = createApi({
    baseUrl: "https://reachpath.test",
    key,
    pluginVersion: "0.1.0",
    instanceId,
    timeScale: 1,
    random: () => 0.5,
    sleep: async (ms) => {
      waits.push(ms);
    },
    log: (event, fields) => lines.push(event + JSON.stringify(fields)),
    fetch: (async (url: string, init: any) => {
      calls.push({ url, init });
      const step = steps.shift();
      if (!step) throw new Error("unexpected request");
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step() : step;
    }) as unknown as typeof fetch,
  });
  return { api, calls, waits, lines };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
const failure = async (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a failure");
    },
    (e) => e as ApiError,
  );

describe("retryDelayMs", () => {
  it("follows 1, 2, 5, 15, 30, 60 seconds with 20% variation", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => retryDelayMs(n, () => 0.5))).toEqual([1000, 2000, 5000, 15000, 30000, 60000, 60000]);
    expect(retryDelayMs(0, () => 0)).toBe(800);
    expect(retryDelayMs(0, () => 1)).toBe(1200);
  });
});

describe("api", () => {
  it("sends the key and versions, refuses redirects and checks the answer", async () => {
    const { api, calls } = setup([json(200, { tasks: [] })]);
    expect(await api.get("/tasks", TaskListResponse)).toEqual({ tasks: [] });
    expect(calls[0]!.url).toBe("https://reachpath.test/api/plugin/v1/tasks");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.headers).toMatchObject({
      Authorization: `Bearer ${key}`,
      "X-Plugin-Version": "0.1.0",
      "X-Instance": instanceId,
    });
    expect(calls[0]!.init.headers).not.toHaveProperty("Idempotency-Key");
  });

  it("retries 5xx and network failures with the same Idempotency-Key", async () => {
    const { api, calls, waits } = setup([json(503, {}), new TypeError("fetch failed"), json(204, null)]);
    await api.post("/tasks/x/progress", { note: "n" }, null);
    expect(waits).toEqual([1000, 2000]);
    const keys = calls.map((c) => c.init.headers["Idempotency-Key"]);
    expect(keys[0]).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(new Set(keys).size).toBe(1);
  });

  it("uses a new Idempotency-Key for each write", async () => {
    const { api, calls } = setup([json(204, null), json(204, null)]);
    await api.post("/a", {}, null);
    await api.post("/a", {}, null);
    expect(calls[0]!.init.headers["Idempotency-Key"]).not.toBe(calls[1]!.init.headers["Idempotency-Key"]);
  });

  it("gives up after six retries with a plain message", async () => {
    const { api, waits } = setup(Array.from({ length: 7 }, () => json(500, {})));
    const e = await failure(api.get("/tasks", TaskListResponse));
    expect(e).toMatchObject({ code: "unavailable" });
    expect(waits).toHaveLength(6);
  });

  it("waits as long as Retry-After says, then repeats the same request", async () => {
    const { api, calls, waits } = setup([
      json(429, { error: { code: "slow_down", message: "x" } }, { "Retry-After": "7" }),
      json(204, null),
    ]);
    await api.post("/a", {}, null);
    expect(waits).toEqual([7000]);
    expect(calls[0]!.init.headers["Idempotency-Key"]).toBe(calls[1]!.init.headers["Idempotency-Key"]);
  });

  it("does not hold a tool for a very long Retry-After", async () => {
    const { api, waits } = setup([json(429, { error: { code: "slow_down", message: "x" } }, { "Retry-After": "600" })]);
    const e = await failure(api.post("/a", {}, null));
    expect(e.code).toBe("slow_down");
    expect(e.message).toContain("600 seconds");
    expect(waits).toEqual([]);
  });

  it.each([
    [401, "key_invalid"],
    [403, "access_revoked"],
    [404, "not_found"],
    [409, "task_taken"],
    [410, "task_expired"],
    [413, "too_large"],
    [422, "invalid"],
    [426, "client_too_old"],
  ])("does not retry %i %s", async (status, code) => {
    const { api, waits } = setup([json(status, { error: { code, message: "From the server." } })]);
    const e = await failure(api.post("/a", {}, null));
    expect(e.code).toBe(code);
    expect(waits).toEqual([]);
    if (code === "key_invalid")
      expect(e.message).toBe("This computer's key no longer works. Add the computer again in ReachPath.");
    else if (code === "client_too_old") expect(e.message).toBe("Update the ReachPath plugin to continue.");
    else expect(e.message).toBe("From the server.");
  });

  it("keeps the key out of errors and logs, even when the server repeats it", async () => {
    const { api, lines } = setup([json(403, { error: { code: "access_revoked", message: `no ${key}\nsecond line` } })]);
    const e = await failure(api.post("/a", {}, null));
    expect(e.message).toBe("no [redacted] second line");
    expect(lines.join("")).not.toContain(key);
  });

  it("reports a body it cannot understand", async () => {
    const { api } = setup([json(200, { tasks: "no" })]);
    expect(await failure(api.get("/tasks", TaskListResponse))).toMatchObject({ code: "bad_response" });
  });

  it("stops waiting when the call is cancelled", async () => {
    const controller = new AbortController();
    const { api, calls } = setup([
      () => {
        controller.abort();
        return json(500, {});
      },
    ]);
    expect(await failure(api.get("/tasks", TaskListResponse, { signal: controller.signal }))).toMatchObject({
      code: "cancelled",
    });
    expect(calls).toHaveLength(1);
  });

  it("tells one listener when the key stops working", async () => {
    const { api } = setup([json(401, { error: { code: "key_invalid", message: "x" } })]);
    const seen: string[] = [];
    api.onError((e) => seen.push(e.code));
    await failure(api.get("/tasks", TaskListResponse));
    expect(seen).toEqual(["key_invalid"]);
  });
});
