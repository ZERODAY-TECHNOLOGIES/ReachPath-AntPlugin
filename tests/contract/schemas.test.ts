import { describe, expect, it } from "vitest";
import {
  AcceptRequest,
  AcceptResponse,
  ComputerKey,
  ErrorBody,
  FinishRequest,
  HeartbeatRequest,
  LIMITS,
  PluginEvent,
  RegisterRequest,
  RETRY_DELAYS_SECONDS,
  UploadFields,
  errorStatus,
  toPermissionMode,
} from "../../src/contract.ts";

const TASK = "01JFXYZ0000000000000000000";
const INSTANCE = "01JFXYZ0000000000000000001";
const PERSON = "01JFXYZ0000000000000000003";

const registration = {
  instance_id: INSTANCE,
  project_ref: "a1".repeat(32),
  project_name: "demo-project",
  computer_name: "demo-computer",
  client: { plugin: "0.1.0", claude_code: "2.1.355", os: "linux" },
  channel: "unknown",
};

describe("requests", () => {
  it("accepts a registration and refuses anything it does not declare", () => {
    expect(RegisterRequest.parse(registration)).toEqual(registration);
    expect(RegisterRequest.safeParse({ ...registration, project_path: "/x" }).success).toBe(false);
    expect(RegisterRequest.safeParse({ ...registration, project_ref: "short" }).success).toBe(false);
  });

  it("knows the permission modes and maps anything else to unknown", () => {
    const body = { instance_id: INSTANCE, permission_mode: "bypassPermissions" };
    expect(AcceptRequest.parse(body)).toEqual(body);
    expect(AcceptRequest.safeParse({ ...body, permission_mode: "yolo" }).success).toBe(false);
    expect(toPermissionMode("acceptEdits")).toBe("acceptEdits");
    expect(toPermissionMode("yolo")).toBe("unknown");
    expect(toPermissionMode(undefined)).toBe("unknown");
  });

  it("holds the answer to its limit and the outcome to its three values", () => {
    const body = { instance_id: INSTANCE, outcome: "done", answer: "a".repeat(LIMITS.answerChars), file_ids: [] };
    expect(FinishRequest.safeParse(body).success).toBe(true);
    expect(FinishRequest.safeParse({ ...body, answer: `${body.answer}a` }).success).toBe(false);
    expect(FinishRequest.safeParse({ ...body, answer: "" }).success).toBe(false);
    expect(FinishRequest.safeParse({ ...body, outcome: "cancelled" }).success).toBe(false);
  });

  it("needs every heartbeat field, with null for no active task", () => {
    const beat = { active_task_id: null, waiting_in_window: false, permission_mode: "default" };
    expect(HeartbeatRequest.parse(beat)).toEqual(beat);
    for (const name of Object.keys(beat)) {
      expect(HeartbeatRequest.safeParse({ ...beat, [name]: undefined }).success, name).toBe(false);
    }
    expect(HeartbeatRequest.safeParse({ ...beat, permission_mode: "everything" }).success).toBe(false);
  });

  it("takes a file name, never a path", () => {
    const sha256 = "0".repeat(64);
    expect(UploadFields.safeParse({ name: "final report.pdf", sha256 }).success).toBe(true);
    for (const name of ["a/b.txt", "a\\b.txt", "", "..", "a\u0000b"]) {
      expect(UploadFields.safeParse({ name, sha256 }).success, JSON.stringify(name)).toBe(false);
    }
  });

  it("recognises a computer key", () => {
    expect(ComputerKey.safeParse(`rpc_${"A".repeat(43)}`).success).toBe(true);
    expect(ComputerKey.safeParse(`rpc_${"A".repeat(42)}`).success).toBe(false);
  });
});

describe("responses", () => {
  it("tolerates fields added later by the server", () => {
    const task = {
      id: TASK,
      kind: "question",
      title: "Retry policy",
      text: "Where is the retry policy set?",
      text_sha256: "b".repeat(64),
      requested_by: { id: PERSON, name: "Sam" },
      source: { type: "email", label: "Email from a customer" },
      expected: "A short answer.",
      read_roots: ["docs"],
      lease_seconds: 90,
      expires_at: "2026-12-23T14:20:00Z",
    };
    expect(AcceptResponse.parse({ ...task, added_later: 1 })).toEqual(task);
  });

  it("gives every error code one status", () => {
    expect(errorStatus).toEqual({
      key_invalid: 401,
      access_revoked: 403,
      session_not_connected: 403,
      not_found: 404,
      task_taken: 409,
      window_busy: 409,
      task_closed: 409,
      needs_owner_approval: 409,
      task_expired: 410,
      too_large: 413,
      invalid: 422,
      client_too_old: 426,
      slow_down: 429,
    });
    expect(ErrorBody.safeParse({ error: { code: "nope", message: "x" } }).success).toBe(false);
  });

  it("types every event by its name", () => {
    const available = {
      event: "task.available",
      data: { task_id: TASK, kind: "task", requested_by: { id: PERSON, name: "Sam" } },
    };
    expect(PluginEvent.parse(available)).toEqual(available);
    expect(PluginEvent.safeParse({ event: "session.changed", data: { session_state: "connected" } }).success).toBe(true);
    expect(PluginEvent.safeParse({ event: "ping", data: {} }).success).toBe(true);
    expect(PluginEvent.safeParse({ event: "session.changed", data: { session_state: "open" } }).success).toBe(false);
    expect(PluginEvent.safeParse({ event: "access.revoked", data: {} }).success).toBe(false);
  });

  it("keeps the retry steps of the specification", () => {
    expect(RETRY_DELAYS_SECONDS).toEqual([1, 2, 5, 15, 30, 60]);
  });
});
