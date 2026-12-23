import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Api, type Fault, type SeenRequest } from "./api.ts";
import { ReachPath } from "./reachpath.ts";

export type { Fault, SeenRequest } from "./api.ts";

/** How often the server looks at the clock by itself. */
const TICK_MS = 1_000;

/**
 * What a test may do to the server: play the people who work in ReachPath,
 * move time and break things. The plugin has no way to reach it.
 */
export class Control extends ReachPath {
  readonly #api: Api;

  constructor() {
    super();
    this.#api = new Api(this);
  }

  /** Every request received so far, without keys and bodies. */
  get requests(): readonly SeenRequest[] {
    return this.#api.seen;
  }

  get api(): Api {
    return this.#api;
  }

  /** The next matching requests fail as described. */
  forceError(fault: Fault): void {
    this.#api.faults.push({ ...fault });
  }

  clearErrors(): void {
    this.#api.faults.length = 0;
  }

  /** Cuts every open event stream, as a lost network would. */
  dropConnections(): void {
    for (const listener of this.listeners) listener.cut();
  }

  /** From now on, older plugins are asked to update. */
  setMinPlugin(version: string): void {
    this.minPlugin = version;
  }

  /** False: a ReachPath from before projects, which neither announces nor knows them. */
  setProjects(on: boolean): void {
    this.hasProjects = on;
  }
}

export interface MockServer {
  /** Origin, without `/api/plugin/v1`. */
  url: string;
  control: Control;
  close(): Promise<void>;
}

export async function startMockServer(options: { port?: number } = {}): Promise<MockServer> {
  const control = new Control();
  const server = createServer((request, response) => {
    control.api.handle(request, response).catch((error: unknown) => {
      // A client that went away is not a fault of the server.
      if (request.errored || response.destroyed) return;
      console.error(error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  const port = await listenLocally(server, options.port ?? 0);
  const timer = setInterval(() => control.tick(), TICK_MS);
  timer.unref();
  return {
    url: `http://127.0.0.1:${port}`,
    control,
    close: () => {
      clearInterval(timer);
      return closeServer(server);
    },
  };
}

/** Only this computer can connect. */
export function listenLocally(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}
