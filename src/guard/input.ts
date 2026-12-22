// What Claude Code sends to a hook on stdin, read strictly: anything unexpected is an error, and an error in `pre` blocks.
import { isSessionId } from "../guard-state.ts";

export interface HookInput {
  session_id: string;
  raw: Record<string, unknown>;
}

export interface ToolCall {
  session_id: string;
  cwd: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  permission_mode: string;
  /** The prompt being answered, or "" when Claude Code did not say. */
  prompt_id: string;
  /** The short name when the tool is one of ours, otherwise null. */
  own: string | null;
  raw: Record<string, unknown>;
}

export const OWN_PREFIX = "mcp__plugin_reachpath_reachpath__";
const OWN_TOOLS = new Set([
  "tasks_list", "task_accept", "task_progress", "task_ask", "task_answers", "task_finish", "task_release",
  "crm_search", "crm_get", "project_search",
]);

export function parseHook(text: string, event: string): HookInput {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || value["hook_event_name"] !== event || !isSessionId(value["session_id"])) {
    throw new Error("unexpected hook input");
  }
  return { session_id: value["session_id"], raw: value };
}

export function parseToolCall(text: string, event: string): ToolCall {
  const { session_id, raw } = parseHook(text, event);
  const { cwd, tool_name, tool_input } = raw;
  if (typeof cwd !== "string" || cwd === "" || typeof tool_name !== "string" || tool_name === "" || !isRecord(tool_input)) {
    throw new Error("unexpected hook input");
  }
  return {
    session_id, cwd, tool_name, tool_input, permission_mode: permissionMode(raw), prompt_id: promptId(raw), own: ownTool(tool_name, raw), raw,
  };
}

export function promptId(raw: Record<string, unknown>): string {
  const id = raw["prompt_id"];
  return typeof id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : "";
}

export function permissionMode(raw: Record<string, unknown>): string {
  const mode = raw["permission_mode"];
  return typeof mode === "string" && /^[A-Za-z]{1,40}$/.test(mode) ? mode : "unknown";
}

function ownTool(name: string, raw: Record<string, unknown>): string | null {
  const short = name.startsWith(OWN_PREFIX) ? name.slice(OWN_PREFIX.length) : "";
  if (!OWN_TOOLS.has(short)) return null;
  // Another server can be named so that its tools look like ours. Since 2.1.274 Claude Code says where it came from.
  if ("mcp_server" in raw) {
    const server = raw["mcp_server"];
    if (!isRecord(server) || server["source"] !== "plugin" || server["name"] !== "plugin:reachpath:reachpath") return null;
  }
  return short;
}

/** The JSON object one of our tools answered with, or null. */
export function parseToolResult(response: unknown): Record<string, unknown> | null {
  let content = response;
  if (isRecord(content)) content = content["content"];
  if (Array.isArray(content)) {
    const only: unknown = content.length === 1 ? content[0] : null;
    content = isRecord(only) && only["type"] === "text" ? only["text"] : null;
  }
  if (typeof content !== "string") return null;
  try {
    const value: unknown = JSON.parse(content);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
