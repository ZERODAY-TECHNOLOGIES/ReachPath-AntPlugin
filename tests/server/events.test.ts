import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/api.ts";
import { createSseParser, followEvents, type SseMessage } from "../../src/events.ts";

const parse = (chunks: string[]) => {
  const out: SseMessage[] = [];
  const parser = createSseParser((m) => out.push(m));
  for (const c of chunks) parser(new TextEncoder().encode(c));
  return out;
};

describe("SSE parser", () => {
  it("reads events split anywhere, with any line ending", () => {
    const text = ': hello\r\nid: 1\r\nevent: task.available\r\ndata: {"a":\r\ndata: 1}\r\n\r\nevent: ping\ndata: {}\n\n';
    const whole = parse([text]);
    expect(whole).toEqual([
      { id: "1", event: "task.available", data: '{"a":\n1}' },
      { id: "1", event: "ping", data: "{}" },
    ]);
    expect(parse([...text])).toEqual(whole);
  });
  it("keeps characters that are split between two chunks", () => {
    const bytes = new TextEncoder().encode("data: é\n\n");
    const out: SseMessage[] = [];
    const parser = createSseParser((m) => out.push(m));
    for (const b of bytes) parser(new Uint8Array([b]));
    expect(out[0]!.data).toBe("é");
  });
  it("ignores an unfinished event and refuses an endless line", () => {
    expect(parse(["data: x\n"])).toEqual([]);
    expect(() => parse(["data: " + "x".repeat(2_000_000)])).toThrow();
  });
});

const task = "01JFABC0000000000000000000";
const body = (...parts: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(new TextEncoder().encode(p));
      c.close();
    },
  });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 800 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
};

function follow(streams: Array<() => Promise<ReadableStream<Uint8Array>>>, fatal: string[] = []) {
  const log: string[] = [];
  const lastIds: Array<string | null> = [];
  const controller = new AbortController();
  const done = followEvents({
    open: async (last, signal) => {
      lastIds.push(last);
      const next = streams.shift();
      return next ? next() : new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    },
    onEvent: (e) => {
      log.push(e.event);
    },
    sync: async () => {
      log.push("sync");
    },
    onRefused: async (e) => {
      fatal.push(e.code);
    },
    timeScale: 0.002,
    signal: controller.signal,
    log: () => {},
  });
  return { log, lastIds, fatal, done, stop: () => controller.abort() };
}

describe("followEvents", () => {
  it("asks for the list after opening, and resumes from the last id", async () => {
    const f = follow([
      async () =>
        body(
          `id: 7\nevent: task.available\ndata: {"task_id":"${task}","kind":"question","requested_by":{"id":"${task}","name":"Ada"}}\n\nevent: ping\ndata: {}\n\n`,
        ),
    ]);
    await until(() => f.lastIds.length === 2);
    expect(f.log.slice(0, 2)).toEqual(["sync", "task.available"]);
    expect(f.log).not.toContain("ping");
    expect(f.lastIds).toEqual([null, "7"]);
    f.stop();
  });

  it("polls while the stream is down and stops when it is back", async () => {
    let timer: NodeJS.Timeout | undefined;
    const alive = async () =>
      new ReadableStream<Uint8Array>({
        start(c) {
          timer = setInterval(() => c.enqueue(new TextEncoder().encode("event: ping\ndata: {}\n\n")), 10);
        },
        cancel() {
          clearInterval(timer);
        },
      });
    const down = async (): Promise<ReadableStream<Uint8Array>> => {
      throw new ApiError("unavailable", "x");
    };
    // Down until a check was made, however long that takes on a busy machine.
    const streams = [down];
    const next = async (): Promise<ReadableStream<Uint8Array>> => {
      if (f.log.includes("sync")) return alive();
      streams.push(next);
      return down();
    };
    streams.push(next);
    const f: ReturnType<typeof follow> = follow(streams);
    await until(() => timer !== undefined);
    const opened = f.lastIds.length;
    expect(opened).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 100));
    const settled = f.log.length;
    // Polling would have added several entries by now: its period is 30 ms at this scale.
    await new Promise((r) => setTimeout(r, 200));
    expect(f.log.length).toBe(settled);
    expect(f.lastIds).toHaveLength(opened);
    f.stop();
  });

  it("treats a silent stream as lost", async () => {
    const f = follow([async () => new ReadableStream()]);
    await until(() => f.lastIds.length === 2);
    f.stop();
  });

  it("skips events it does not know or cannot read", async () => {
    const f = follow([
      async () =>
        body(
          'event: new.thing\ndata: {}\n\nevent: task.answered\ndata: nope\n\nevent: session.changed\ndata: {"session_state":"connected"}\n\n',
        ),
    ]);
    await until(() => f.log.includes("session.changed"));
    expect(f.log.filter((x) => x !== "sync")).toEqual(["session.changed"]);
    f.stop();
  });

  it("ends for good when the key no longer works", async () => {
    const f = follow([
      async () => {
        throw new ApiError("key_invalid", "x");
      },
    ]);
    await f.done;
    expect(f.fatal).toEqual([]);
    expect(f.lastIds).toHaveLength(1);
  });

  it("reports a refused stream so that the window can register again", async () => {
    const f = follow([
      async () => {
        throw new ApiError("not_found", "x");
      },
    ]);
    await until(() => f.fatal.length === 1);
    f.stop();
    await f.done;
  });
});
