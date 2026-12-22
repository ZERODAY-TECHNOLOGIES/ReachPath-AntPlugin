// Starts the real built server the way Claude Code does and talks MCP to it over stdio.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { build } from "../../scripts/build.mjs";

export const KEY = "rpc_" + "K".repeat(43);
export const SESSION = "test-session";
/** The Node the built files run on. CI tests them on Node 20, on which the test tools themselves no longer run. */
export const NODE = process.env.REACHPATH_TEST_NODE || process.execPath;

export type Folder = { root: string; project: string; data: string; remove: () => void };
export function makeFolder(name = "Demo"): Folder {
  const root = mkdtempSync(join(tmpdir(), "rp server "));
  const project = join(root, name);
  const data = join(root, "data");
  mkdirSync(project);
  mkdirSync(data);
  return { root, project, data, remove: () => rmSync(root, { recursive: true, force: true }) };
}

export async function buildServer(options: { dev: boolean; url?: string }): Promise<{ file: string; remove: () => void }> {
  const out = mkdtempSync(join(tmpdir(), "rp build "));
  await build({ ...options, out, only: ["server"] });
  return { file: join(out, "server.mjs"), remove: () => rmSync(out, { recursive: true, force: true }) };
}

export type StartOptions = {
  file: string;
  folder: Folder;
  url?: string;
  key?: string;
  env?: Record<string, string>;
  version?: string;
  timeScale?: number;
};

export async function start(options: StartOptions) {
  const { file, folder } = options;
  const transport = new StdioClientTransport({
    command: NODE,
    args: [file],
    cwd: folder.project,
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      REACHPATH_KEY: options.key ?? KEY,
      REACHPATH_DATA: folder.data,
      CLAUDE_PROJECT_DIR: folder.project,
      CLAUDE_CODE_SESSION_ID: SESSION,
      REACHPATH_DEV_TIME_SCALE: String(options.timeScale ?? 0.01),
      ...(options.url ? { REACHPATH_DEV_URL: options.url } : {}),
      ...options.env,
    },
  });
  let stderr = "";
  transport.stderr!.on("data", (chunk) => {
    stderr += chunk;
  });
  const client = new Client({ name: "claude-code", version: options.version ?? "2.1.355" });
  const notices: Array<{ content: string; meta: Record<string, string> }> = [];
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === "notifications/claude/channel") notices.push(n.params as never);
  };
  // Anything on stdout that is not the protocol ends up here.
  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error);
  const started = Date.now();
  await client.connect(transport);
  const connectMs = Date.now() - started;
  const texts: string[] = [];

  return {
    client,
    transport,
    notices,
    errors,
    connectMs,
    /** Everything the model or the log could show. */
    visible: () => stderr + JSON.stringify(notices) + texts.join("\n"),
    stderr: () => stderr,
    async call(name: string, args: Record<string, unknown> = {}, toolUseId?: string): Promise<any> {
      const result = (await client.callTool({
        name,
        arguments: args,
        ...(toolUseId === undefined ? {} : { _meta: { "claudecode/toolUseId": toolUseId } }),
      })) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      const text = result.content[0]!.text;
      texts.push(text);
      const body = JSON.parse(text);
      if (body.ok !== !result.isError) throw new Error("isError does not match ok");
      return body;
    },
    close: () => client.close(),
  };
}

export async function until(check: () => boolean | Promise<boolean>, what = "condition", ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A small server for what the mock server does not do: strange answers and exact timing. */
export async function stub(handle: (request: IncomingMessage & { text: string }, response: ServerResponse) => void) {
  const requests: Array<{ method: string; url: string; headers: IncomingMessage["headers"]; body: string; at: number }> = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", () => {
      requests.push({
        method: request.method!,
        url: request.url!.replace("/api/plugin/v1", ""),
        headers: request.headers,
        body: text,
        at: Date.now(),
      });
      handle(Object.assign(request, { text }), response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
