// One running process of the plugin: registration, heartbeat, closing.
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Api, ApiError } from "./api.ts";
import { type HeartbeatRequest, paths, type RegisterRequest, RegisterResponse, type SessionState } from "./contract.ts";
import type { Log } from "./log.ts";

const READY_WAIT_MS = 5_000;
const REGISTER_AGAIN_MS = 60_000;
// Three heartbeats are exactly as long as a task is held for this window, so a lost one cannot wait for the next.
const HEARTBEAT_AGAIN_MS = 5_000;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now = Date.now()): string {
  let time = "";
  for (let i = 0, rest = now; i < 10; i++, rest = Math.floor(rest / 32)) time = CROCKFORD[rest % 32] + time;
  return time + [...randomBytes(16)].map((byte) => CROCKFORD[byte % 32]).join("");
}

/** The full path stays on this computer: only the folder name and a keyed hash are sent. */
export function identifyProject(dataDir: string, projectDir: string): { ref: string; name: string } {
  const real = realpathSync.native(projectDir);
  return {
    ref: createHmac("sha256", projectSecret(dataDir)).update(real).digest("hex"),
    name: basename(real).slice(0, 255) || "project",
  };
}

function projectSecret(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, "project-secret");
  try {
    writeFileSync(file, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // Another window may be writing it at this very moment.
  for (let i = 0; i < 20; i++) {
    const secret = readFileSync(file, "utf8");
    if (/^[0-9a-f]{64}$/.test(secret)) return secret;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  throw new Error("project secret is damaged");
}

export type InstanceOptions = {
  id: string;
  api: Pick<Api, "post">;
  details: Pick<RegisterRequest, "project_ref" | "project_name" | "computer_name" | "client">;
  status: () => HeartbeatRequest;
  onState: (state: SessionState) => void;
  timeScale: number;
  signal: AbortSignal;
  log: Log;
};

export type Instance = ReturnType<typeof createInstance>;

export function createInstance(options: InstanceOptions) {
  const { id, api, details, status, onState, timeScale, signal, log } = options;
  let registered = false;
  let features: string[] = [];
  let lastError: ApiError | null = null;
  let waiting: Array<() => void> = [];

  const wait = (ms: number) => delay(ms * timeScale, undefined, { signal }).catch(() => {});
  const wake = () => {
    for (const resolve of waiting) resolve();
    waiting = [];
  };

  async function register(): Promise<RegisterResponse | null> {
    while (!signal.aborted) {
      try {
        const answer = await api.post(
          paths.instances(),
          { instance_id: id, ...details, channel: "unknown" } satisfies RegisterRequest,
          RegisterResponse,
          { signal },
        );
        registered = true;
        features = answer.features ?? [];
        lastError = null;
        log("registered", { instance_id: id, state: answer.session_state });
        onState(answer.session_state);
        wake();
        return answer;
      } catch (error) {
        if (!(error instanceof ApiError) || error.code === "cancelled") return null;
        lastError = error;
        log("register_failed", { code: error.code });
        wake();
        if (isFinal(error)) return null;
        await wait(REGISTER_AGAIN_MS);
      }
    }
    return null;
  }

  async function run() {
    let answer = await register();
    let lost = false;
    while (answer && !signal.aborted) {
      await wait(lost ? HEARTBEAT_AGAIN_MS : answer.heartbeat_seconds * 1000);
      if (signal.aborted) return;
      try {
        // Sent again from here, not by the client: the status is the one of that moment, never an old one.
        lost = false;
        await api.post(paths.heartbeat(id), status(), null, { signal, retries: 0 });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.code !== "cancelled") log("heartbeat_failed", { code: error.code });
        if (isFinal(error)) return;
        lost = error.code === "unavailable";
        if (error.code === "not_found") {
          registered = false;
          answer = await register();
        }
      }
    }
  }

  /** Asks for the state of the window again. The answer goes to `onState`. */
  async function refresh() {
    if (registered) await register();
  }

  return {
    id,
    start() {
      void run();
    },
    refresh,
    /** ReachPath may have been updated since this window registered, so a no is asked for once more. */
    async offers(feature: string): Promise<boolean> {
      if (!features.includes(feature)) await Promise.race([refresh(), delay(READY_WAIT_MS, undefined, { ref: false })]);
      return features.includes(feature);
    },
    /** Resolves when the window is registered. Rejects when that is not possible right now. */
    async ready(): Promise<void> {
      if (!registered && !lastError) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          new Promise<void>((resolve) => waiting.push(resolve)),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, READY_WAIT_MS);
          }),
        ]);
        clearTimeout(timer);
      }
      if (!registered) throw lastError ?? new ApiError("unavailable", "ReachPath cannot be reached right now. Try again later.");
    },
    isRegistered: () => registered,
  };
}

/** Nothing changes until the user acts, so there is no point in trying again. */
export function isFinal(error: ApiError): boolean {
  return error.code === "key_invalid" || error.code === "client_too_old";
}
