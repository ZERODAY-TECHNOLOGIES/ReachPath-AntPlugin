import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RegisterResponse, paths } from "../src/contract.ts";
import { Client, ulid } from "../tests/contract/client.ts";
import { registration } from "../tests/contract/suite.ts";
import { parseOptions, start } from "./main.ts";

describe("the command line", () => {
  it("reads the ports and refuses anything else", () => {
    expect(parseOptions([])).toEqual({ port: 0, controlPort: 0 });
    expect(parseOptions(["--port", "4010", "--control-port=4011"])).toEqual({ port: 4010, controlPort: 4011 });
    expect(() => parseOptions(["--port", "http"])).toThrow("port");
    expect(() => parseOptions(["--host", "0.0.0.0"])).toThrow();
  });

  it("starts with an owner, a colleague and a computer key ready to use", async () => {
    const running = await start({ port: 0, controlPort: 0 });
    try {
      const { info } = running;
      const client = new Client(info.url, info.computer_key, ulid());
      const reply = await client.call("POST", paths.instances(), { body: registration(client.instanceId ?? "") });
      expect(RegisterResponse.parse(reply.body).session_state).toBe("pending_owner");
      const listed = await fetch(info.control_url, {
        method: "POST",
        headers: { Authorization: `Bearer ${info.control_token}` },
        body: JSON.stringify({ method: "listSessions" }),
      });
      expect(await listed.json()).toMatchObject({ result: [{ state: "pending_owner", ownerId: info.owner.id }] });
      expect(info.colleague.id).not.toBe(info.owner.id);
    } finally {
      await running.close();
    }
  });

  // Node runs TypeScript by itself from 22.18; older versions use the built file.
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  it.runIf(major > 22 || (major === 22 && minor >= 18))("prints one line of JSON and stays up", async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      const line = await new Promise<string>((resolve) => createInterface(child.stdout).once("line", resolve));
      const info = JSON.parse(line) as { url: string };
      expect((await fetch(`${info.url}/api/plugin/v1/tasks`)).status).toBe(401);
    } finally {
      child.kill();
      await exited;
    }
  });
});
