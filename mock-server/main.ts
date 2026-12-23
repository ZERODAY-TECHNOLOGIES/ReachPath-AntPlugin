/**
 * Runs the mock server from the command line:
 *
 *   node mock-server/main.ts [--port 4010] [--control-port 4011]
 *
 * Before Node 22.18, build it first with `node scripts/build.mjs --dev` and use
 * `npm run mock -- --port 4010`.
 *
 * It prints one line of JSON: the address for the plugin, a computer key, the
 * people it made, and the address and token of the control (see
 * `control-server.ts`). Everything lives in memory and is gone when it stops.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startControlServer } from "./control-server.ts";
import { startMockServer } from "./index.ts";

export interface Options {
  port: number;
  controlPort: number;
}

export function parseOptions(args: string[]): Options {
  const { values } = parseArgs({
    args,
    options: { port: { type: "string", default: "0" }, "control-port": { type: "string", default: "0" } },
  });
  const port = (value: string) => {
    if (!/^\d{1,5}$/.test(value) || Number(value) > 65_535) throw new Error(`not a port: ${value}`);
    return Number(value);
  };
  return { port: port(values.port), controlPort: port(values["control-port"]) };
}

export async function start(options: Options) {
  const server = await startMockServer({ port: options.port });
  const remote = await startControlServer(server.control, { port: options.controlPort }).catch(async (error: unknown) => {
    await server.close();
    throw error;
  });
  const { id: organizationId } = server.control.createOrganization();
  const owner = server.control.createPerson({ organizationId, name: "Robin" });
  const colleague = server.control.createPerson({ organizationId, name: "Sam" });
  const { key } = server.control.createComputer({ personId: owner.id });
  const project = server.control.createProject({
    organizationId,
    startedBy: owner.id,
    name: "Demo project",
    brief: "Everything here is made up. A short guide for people who start with the plugin.",
  });
  const outline = server.control.createProjectTask({ projectId: project.id, title: "Write the outline", responsibleId: owner.id, state: "doing" });
  server.control.createProjectTask({
    projectId: project.id,
    title: "Write the first page",
    responsibleId: owner.id,
    description: "- [ ] what it is for\n- [ ] how to start",
    doneWhen: "Somebody new can start with it alone.",
    needs: [outline.id],
  });
  return {
    info: {
      url: server.url,
      computer_key: key,
      control_url: remote.url,
      control_token: remote.token,
      organization_id: organizationId,
      owner,
      colleague,
    },
    close: async () => {
      await Promise.all([server.close(), remote.close()]);
    },
  };
}

function isMain(): boolean {
  const script = process.argv[1];
  return script !== undefined && realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
}

if (isMain()) {
  try {
    const { info } = await start(parseOptions(process.argv.slice(2)));
    console.log(JSON.stringify(info));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
