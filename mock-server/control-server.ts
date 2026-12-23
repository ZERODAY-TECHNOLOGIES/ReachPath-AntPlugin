import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { type Control, closeServer, listenLocally } from "./index.ts";
import { sha256 } from "./reachpath.ts";

/** What may be called from outside. Anything else does not exist. */
const methods = [
  "createOrganization",
  "createPerson",
  "createComputer",
  "revokeComputer",
  "setSessionState",
  "configureSession",
  "listSessions",
  "getSession",
  "createGrant",
  "revokeGrant",
  "createTask",
  "approveTask",
  "rejectTask",
  "changeTaskText",
  "cancelTask",
  "answerQuestion",
  "getTask",
  "createCompany",
  "createProject",
  "createProjectTask",
  "setProjectState",
  "advanceClock",
  "forceError",
  "clearErrors",
  "dropConnections",
  "setMinPlugin",
  "setProjects",
] as const satisfies ReadonlyArray<keyof Control>;

export interface ControlServer {
  url: string;
  token: string;
  close(): Promise<void>;
}

/**
 * The same control over HTTP, on a port of its own and with a token of its own:
 * `POST /` with `{ "method": "createTask", "args": [{ ... }] }` returns
 * `{ "result": ... }`, or `400` and `{ "error": "..." }`. The extra method
 * `requests` lists what the API received.
 */
export async function startControlServer(control: Control, options: { port?: number } = {}): Promise<ControlServer> {
  const token = randomBytes(24).toString("base64url");
  const expected = Buffer.from(sha256(`Bearer ${token}`));
  const server = createServer(async (request, response) => {
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
    };
    try {
      let text = "";
      request.setEncoding("utf8");
      for await (const chunk of request) text += chunk;
      if (!timingSafeEqual(Buffer.from(sha256(request.headers.authorization ?? "")), expected)) {
        reply(401, { error: "wrong token" });
        return;
      }
      reply(200, { result: call(control, JSON.parse(text)) ?? null });
    } catch (error) {
      reply(400, { error: error instanceof Error ? error.message : "failed" });
    }
  });
  const port = await listenLocally(server, options.port ?? 0);
  return { url: `http://127.0.0.1:${port}/`, token, close: () => closeServer(server) };
}

function call(control: Control, input: { method?: unknown; args?: unknown }): unknown {
  if (input.method === "requests") return control.requests;
  const method = methods.find((name) => name === input.method);
  if (!method) throw new Error("no such method");
  const args = Array.isArray(input.args) ? input.args : [];
  return (control[method] as (...args: unknown[]) => unknown).apply(control, args);
}
