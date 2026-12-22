import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildServer, type Folder, KEY, makeFolder, NODE, SESSION, start, stub, until } from "./harness.ts";

let dev: { file: string; remove: () => void };
let release: { file: string; remove: () => void };
let folder: Folder;
beforeAll(async () => {
  dev = await buildServer({ dev: true });
  release = await buildServer({ dev: false });
});
afterAll(() => {
  dev.remove();
  release.remove();
});
beforeEach(() => {
  folder = makeFolder();
});
afterEach(() => folder.remove());

const id = "01JFABC0000000000000000002";
const registered = (state = "connected") =>
  JSON.stringify({ session_id: id, session_state: state, session_name: "Demo", heartbeat_seconds: 30, min_plugin: "0.1.0" });

describe("protocol", () => {
  // Claude Code does not register a channel on a server that negotiates 2026-07-28.
  it("stays below revision 2026-07-28", async () => {
    for (const version of [LATEST_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS])
      expect(version < "2026-07-28", version).toBe(true);

    // The same first messages as Claude Code 2.1.355: a probe for the new revision, then the older handshake.
    const child = spawn(NODE, [release.file], { cwd: folder.project, env: { PATH: process.env.PATH } });
    const lines: any[] = [];
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const parts = buffer.split("\n");
      buffer = parts.pop()!;
      for (const part of parts) lines.push(JSON.parse(part));
    });
    const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    const clientInfo = { name: "claude-code", version: "2.1.355" };
    send({
      id: "probe",
      method: "server/discover",
      params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": clientInfo },
      },
    });
    await until(() => lines.length === 1);
    expect(lines[0]).toMatchObject({ id: "probe", error: { code: -32601 } });
    send({ id: 1, method: "initialize", params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo } });
    await until(() => lines.length === 2);
    expect(lines[1].result.protocolVersion < "2026-07-28").toBe(true);
    child.stdin.end();
    await until(() => child.exitCode !== null);
  });

  it("declares tools and the channel, and never the permission relay", async () => {
    const s = await start({ file: release.file, folder });
    expect(s.client.getServerCapabilities()).toEqual({ tools: {}, experimental: { "claude/channel": {} } });
    expect(s.client.getServerVersion()).toMatchObject({ name: "reachpath", version: "0.1.0" });
    const instructions = s.client.getInstructions()!;
    for (const part of ["task_accept", "task_ask", "task_finish", "permission", "email"]) expect(instructions).toContain(part);
    expect(readFileSync(release.file, "utf8")).not.toContain("claude/channel/permission");
    await s.close();
  });
});

describe("tools a client receives", () => {
  // The guard refuses ToolSearch while a task is being accepted and when its note cannot be read.
  // The way out must already be loaded then. The others can be searched for, so they do not take up context.
  it("has only task_release loaded from the start", async () => {
    const s = await start({ file: release.file, folder });
    const { tools } = await s.client.listTools();
    expect(tools.filter((tool) => tool._meta?.["anthropic/alwaysLoad"] === true).map((tool) => tool.name)).toEqual(["task_release"]);
    await s.close();
  });
});

describe("without a ReachPath address", () => {
  it("starts, makes no request and says that it is not configured", async () => {
    const trap = await stub((_request, response) => response.end());
    const s = await start({ file: release.file, folder, url: trap.url });
    expect((await s.client.listTools()).tools.length).toBeGreaterThanOrEqual(9);
    expect(await s.call("tasks_list")).toMatchObject({
      ok: false,
      code: "not_configured",
      message: expect.stringContaining("without a ReachPath address"),
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(trap.requests).toEqual([]);
    await s.close();
    await trap.close();
  });

  it("has no trace of the development address", () => {
    expect(readFileSync(release.file, "utf8")).not.toMatch(/REACHPATH_DEV_/);
    expect(readFileSync(dev.file, "utf8")).toMatch(/REACHPATH_DEV_URL/);
  });

  it("refuses an address that is not this computer in a development build", async () => {
    const s = await start({ file: dev.file, folder, url: "http://localhost:9" });
    expect(await s.call("tasks_list")).toMatchObject({ code: "not_configured" });
    await s.close();
  });
});

describe("without a network", () => {
  it("starts at once, stays quiet and answers tools", async () => {
    const s = await start({ file: dev.file, folder, url: "http://127.0.0.1:9", timeScale: 1 });
    expect(s.connectMs).toBeLessThan(3000);
    expect((await s.client.listTools()).tools.length).toBeGreaterThanOrEqual(9);
    const started = Date.now();
    expect(await s.call("tasks_list")).toMatchObject({ ok: false, code: "unavailable" });
    expect(Date.now() - started).toBeLessThan(7000);
    expect(s.notices).toEqual([]);
    expect(s.errors).toEqual([]);
    await s.close();
  }, 15_000);

  it("answers initialization before the first request, and does not wait for a slow network", async () => {
    const slow = await stub(() => {});
    const s = await start({ file: dev.file, folder, url: slow.url });
    await until(() => slow.requests.length === 1);
    expect(slow.requests[0]).toMatchObject({ method: "POST", url: "/instances" });
    await s.close();
    await slow.close();
  });
});

describe("the key", () => {
  it("stops everything when it no longer works, and never shows", async () => {
    const server = await stub((_request, response) =>
      response
        .writeHead(401, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { code: "key_invalid", message: `bad key ${KEY}` } })),
    );
    const s = await start({ file: dev.file, folder, url: server.url });
    expect(await s.call("tasks_list")).toEqual({
      ok: false,
      code: "key_invalid",
      message: "This computer's key no longer works. Add the computer again in ReachPath.",
    });
    expect(await s.call("crm_search", { query: "xx" })).toMatchObject({ code: "key_invalid" });
    await new Promise((r) => setTimeout(r, 300));
    expect(server.requests).toHaveLength(1);
    expect(s.visible()).not.toContain(KEY);
    await s.close();
    await server.close();
  });

  it("is asked for in words when it is missing", async () => {
    const s = await start({ file: dev.file, folder, url: "http://127.0.0.1:9", key: "pasted-wrong" });
    const body = await s.call("tasks_list");
    expect(body).toMatchObject({ code: "not_configured", message: expect.stringContaining("computer key") });
    expect(s.visible()).not.toContain("pasted-wrong");
    await s.close();
  });
});

describe("what is sent at the start", () => {
  it("has the folder name and versions, never the full path", async () => {
    const server = await stub((_request, response) =>
      response.writeHead(200, { "content-type": "application/json" }).end(registered("pending_owner")),
    );
    const s = await start({ file: dev.file, folder, url: server.url });
    await until(() => server.requests.length >= 1);
    const first = server.requests[0]!;
    expect(JSON.parse(first.body)).toMatchObject({
      project_name: "Demo",
      client: { plugin: "0.1.0", claude_code: "2.1.355", os: process.platform },
      channel: "unknown",
    });
    expect(first.headers).toMatchObject({ authorization: `Bearer ${KEY}`, "x-plugin-version": "0.1.0" });
    await s.close();
    expect(server.requests.map((r) => JSON.stringify(r)).join("")).not.toContain(folder.root);
    expect(s.visible()).not.toContain(folder.root);
    await server.close();
  });
});

describe("closing", () => {
  const answers = (deleteAnswers: boolean) =>
    stub((request, response) => {
      if (request.url!.endsWith("/events"))
        return void response.writeHead(200, { "content-type": "text/event-stream" }).write(": open\n\n");
      if (request.method === "DELETE") return void (deleteAnswers && response.writeHead(204).end());
      if (request.url!.endsWith("/instances"))
        return void response.writeHead(200, { "content-type": "application/json" }).end(registered());
      response.writeHead(200, { "content-type": "application/json" }).end('{"tasks":[]}');
    });
  const run = async (url: string) => {
    const child = spawn(NODE, [dev.file], {
      cwd: folder.project,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: process.env.PATH,
        REACHPATH_KEY: KEY,
        REACHPATH_DATA: folder.data,
        REACHPATH_DEV_URL: url,
        CLAUDE_CODE_SESSION_ID: SESSION,
      },
    });
    child.stdin.write(
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"claude-code","version":"2.1.355"}}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    );
    return { child, exited: new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code))) };
  };

  // Claude Code 2.1.355 sends SIGINT, SIGTERM 100 ms later and SIGKILL 400 ms after that; on Windows it closes stdin.
  it.each(["stdin", "SIGINT", "SIGTERM"] as const)("says goodbye and leaves on %s", async (how) => {
    if (how !== "stdin" && process.platform === "win32") return;
    const server = await answers(true);
    const { child, exited } = await run(server.url);
    await until(() => server.requests.some((r) => r.url.endsWith("/events")) && server.requests.some((r) => r.url === "/tasks"));
    const at = Date.now();
    if (how === "stdin") child.stdin.end();
    else {
      child.kill(how);
      setTimeout(() => child.kill("SIGTERM"), 20);
    }
    expect(await exited).toBe(0);
    expect(Date.now() - at).toBeLessThan(1500);
    expect(server.requests.at(-1)).toMatchObject({ method: "DELETE", url: expect.stringMatching(/^\/instances\/[0-9A-Z]{26}$/) });
    await server.close();
  });

  it("does not wait more than 2 seconds for an answer", async () => {
    const server = await answers(false);
    const { child, exited } = await run(server.url);
    await until(() => server.requests.some((r) => r.url === "/tasks"));
    const at = Date.now();
    child.stdin.end();
    expect(await exited).toBe(0);
    // The process needs time to start its end and to stop, more on a busy machine.
    expect(Date.now() - at).toBeLessThan(4000);
    await server.close();
  });
});
