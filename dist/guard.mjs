import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);

// src/guard/run.ts
import { statSync as statSync2 } from "node:fs";

// src/guard-state.ts
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
var GUARD_VERSION = 1, STATES = ["accepting", "question", "task", "closing"], SESSION_ID = /^[A-Za-z0-9-]{1,64}$/, MAX_AGE_MS = 10080 * 60 * 1e3, LOCK_ABANDONED_MS = 1e4, LOCK_WAIT_MS = 3e3;
function isSessionId(value) {
  return typeof value == "string" && SESSION_ID.test(value);
}
function guardDir(dataDir) {
  if (dataDir === "") throw new Error("no data folder");
  return join(dataDir, "guard");
}
function guardFile(dataDir, sessionId) {
  if (!isSessionId(sessionId)) throw new Error("invalid session id");
  return join(guardDir(dataDir), `${sessionId}.json`);
}
function readGuardState(dataDir, sessionId) {
  let file = guardFile(dataDir, sessionId), text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return codeOf(error) === "ENOENT" ? { status: "none" } : { status: "unreadable", reason: "io" };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { status: "unreadable", reason: "corrupt" };
  }
  if (typeof value != "object" || value === null || Array.isArray(value)) return { status: "unreadable", reason: "corrupt" };
  let raw = value;
  if (raw.v !== GUARD_VERSION) return { status: "unreadable", reason: "version" };
  let { state, task_id, read_roots, permission_mode, updated_at, waiting = !1, host_pid = 0, ended_prompt = "" } = raw;
  return !STATES.some((name) => name === state) || typeof task_id != "string" || !Array.isArray(read_roots) || !read_roots.every((root) => typeof root == "string") || typeof permission_mode != "string" || typeof updated_at != "string" || typeof waiting != "boolean" || typeof host_pid != "number" || typeof ended_prompt != "string" ? { status: "unreadable", reason: "corrupt" } : {
    status: "ok",
    state: {
      v: GUARD_VERSION,
      state,
      task_id,
      read_roots,
      permission_mode,
      updated_at,
      waiting,
      host_pid,
      ended_prompt
    }
  };
}
function writeGuardState(dataDir, sessionId, state) {
  let target = guardFile(dataDir, sessionId);
  mkdirSync(guardDir(dataDir), { recursive: !0, mode: 448 });
  let temporary = `${target}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(state), { flag: "wx", mode: 384 }), retryWhileHeld(() => renameSync(temporary, target));
  } catch (error) {
    throw rmSync(temporary, { force: !0 }), error;
  }
}
function deleteGuardState(dataDir, sessionId) {
  let target = guardFile(dataDir, sessionId);
  retryWhileHeld(() => rmSync(target, { force: !0 }));
}
function updateGuardState(dataDir, sessionId, change, options = {}) {
  let lock = join(guardDir(dataDir), `${sessionId}.lock`);
  guardFile(dataDir, sessionId), mkdirSync(guardDir(dataDir), { recursive: !0, mode: 448 }), takeLock(lock, options.waitMs ?? LOCK_WAIT_MS);
  try {
    let next = change(readGuardState(dataDir, sessionId));
    next === null ? deleteGuardState(dataDir, sessionId) : next !== void 0 && writeGuardState(dataDir, sessionId, next);
  } finally {
    retryWhileHeld(() => rmSync(lock, { force: !0 }));
  }
}
function takeLock(lock, waitMs) {
  let deadline = Date.now() + waitMs;
  for (; ; ) {
    try {
      closeSync(openSync(lock, "wx", 384));
      return;
    } catch (error) {
      let code = codeOf(error);
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw error;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > LOCK_ABANDONED_MS) {
        rmSync(lock, { force: !0 });
        continue;
      }
    } catch {
    }
    if (Date.now() >= deadline) throw new Error("guard state is busy");
    sleep(5);
  }
}
function retryWhileHeld(action) {
  for (let attempt = 0; ; attempt += 1)
    try {
      action();
      return;
    } catch (error) {
      let code = codeOf(error);
      if (attempt >= 50 || code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw error;
      sleep(10);
    }
}
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function codeOf(error) {
  return error?.code;
}

// src/paths.ts
import { closeSync as closeSync2, constants, fstatSync, lstatSync, openSync as openSync2, readdirSync as readdirSync2, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
var MAX_HANDOVER_BYTES = 20 * 1024 * 1024, disk = { realpath: (path) => realpathSync.native(path), list: (directory) => readdirSync2(directory) };
function checkPath(input2, options) {
  let platform = options.platform ?? process.platform, fs = options.fs ?? disk, path = platform === "win32" ? win32 : posix, spelling = checkSpelling(input2, platform);
  if (spelling !== null) return refuse(spelling);
  if (!path.isAbsolute(options.cwd)) return refuse("invalid");
  let asked = path.resolve(options.cwd, input2), realPath;
  try {
    realPath = fs.realpath(asked);
  } catch {
    return refuse("missing");
  }
  return /^[\\/]{2}/.test(realPath) ? refuse("network") : options.roots.some((root) => rootContains(root, realPath, path, platform, fs)) ? `${asked}/${realPath}`.split(/[\\/]/).some(isSecretName) || hidesBehindShortName(realPath, path, platform, fs) ? refuse("secret") : { ok: !0, realPath } : refuse("outside");
}
function isInside(realPath, realRoot, platform = process.platform) {
  let inner = segments(realPath, platform).map((part) => comparable(part, platform)), outer = segments(realRoot, platform).map((part) => comparable(part, platform));
  return outer.length <= inner.length && outer.every((part, index) => part === inner[index]);
}
var SECRET_NAMES = /* @__PURE__ */ new Set([
  ".git",
  ".ssh",
  ".aws",
  ".azure",
  ".claude",
  ".gnupg",
  ".kube",
  ".docker",
  ".netrc",
  "_netrc",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  ".git-credentials"
]), SECRET_STARTS = [".env", "id_", "credentials", "secrets", ".credentials", ".secrets"], SECRET_ENDS = [".pem", ".key", ".pfx", ".p12", ".kdbx", ".ppk", ".jks", ".keystore"];
function isSecretName(name) {
  let plain = name.normalize("NFKC").replace(new RegExp("\\p{Default_Ignorable_Code_Point}", "gu"), "").toLowerCase().replace(/[. ]+$/, "");
  return SECRET_NAMES.has(plain) || SECRET_STARTS.some((start) => plain.startsWith(start)) || SECRET_ENDS.some((end) => plain.endsWith(end));
}
function checkSpelling(input2, platform) {
  if (typeof input2 != "string" || input2 === "" || input2.includes("\0")) return "invalid";
  if (/^[\\/]{2}/.test(input2)) return "network";
  if (input2 !== input2.trim() || input2.startsWith("~")) return "invalid";
  if (input2.split(/[\\/]/).includes("..")) return "traversal";
  if (platform !== "win32") return null;
  if (/^[\\/]/.test(input2)) return "invalid";
  let rest = /^[A-Za-z]:[\\/]/.test(input2) ? input2.slice(2) : input2;
  if (rest.includes(":")) return "stream";
  if (/[<>"|?*\u0001-\u001f]/.test(rest)) return "invalid";
  let doubtful = (part) => part !== "." && /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(\.|$)/i.test(part);
  return rest.split(/[\\/]/).some(doubtful) ? "invalid" : null;
}
function rootContains(root, realPath, path, platform, fs) {
  if (!path.isAbsolute(root)) return !1;
  try {
    return isInside(realPath, fs.realpath(root), platform);
  } catch {
    return !1;
  }
}
function hidesBehindShortName(realPath, path, platform, fs) {
  for (let at = realPath; at !== path.dirname(at); at = path.dirname(at))
    if (/~\d/.test(path.basename(at)))
      try {
        let wanted = comparable(path.basename(at), platform);
        if (!fs.list(path.dirname(at)).some((name) => comparable(name, platform) === wanted)) return !0;
      } catch {
        return !0;
      }
  return !1;
}
function segments(path, platform) {
  return path.split(platform === "win32" ? /[\\/]/ : "/").filter((part) => part !== "");
}
function comparable(part, platform) {
  return platform === "win32" ? part.toLowerCase() : platform === "darwin" ? part.normalize("NFC").toLowerCase() : part;
}
function refuse(reason) {
  return { ok: !1, reason };
}

// src/guard/input.ts
var PREFIX = "mcp__plugin_reachpath_reachpath__", OWN_TOOLS = /* @__PURE__ */ new Set([
  "tasks_list",
  "task_accept",
  "task_progress",
  "task_ask",
  "task_answers",
  "task_finish",
  "task_release",
  "crm_search",
  "crm_get",
  "project_search"
]);
function parseHook(text, event) {
  let value = JSON.parse(text);
  if (!isRecord(value) || value.hook_event_name !== event || !isSessionId(value.session_id))
    throw new Error("unexpected hook input");
  return { session_id: value.session_id, raw: value };
}
function parseToolCall(text, event) {
  let { session_id, raw } = parseHook(text, event), { cwd, tool_name, tool_input } = raw;
  if (typeof cwd != "string" || cwd === "" || typeof tool_name != "string" || tool_name === "" || !isRecord(tool_input))
    throw new Error("unexpected hook input");
  return {
    session_id,
    cwd,
    tool_name,
    tool_input,
    permission_mode: permissionMode(raw),
    prompt_id: promptId(raw),
    own: ownTool(tool_name, raw),
    raw
  };
}
function promptId(raw) {
  let id = raw.prompt_id;
  return typeof id == "string" && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : "";
}
function permissionMode(raw) {
  let mode = raw.permission_mode;
  return typeof mode == "string" && /^[A-Za-z]{1,40}$/.test(mode) ? mode : "unknown";
}
function ownTool(name, raw) {
  let short = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : "";
  if (!OWN_TOOLS.has(short)) return null;
  if ("mcp_server" in raw) {
    let server = raw.mcp_server;
    if (!isRecord(server) || server.source !== "plugin" || server.name !== "plugin:reachpath:reachpath") return null;
  }
  return short;
}
function parseToolResult(response) {
  let content = response;
  if (isRecord(content) && (content = content.content), Array.isArray(content)) {
    let only = content.length === 1 ? content[0] : null;
    content = isRecord(only) && only.type === "text" ? only.text : null;
  }
  if (typeof content != "string") return null;
  try {
    let value = JSON.parse(content);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}
function isRecord(value) {
  return typeof value == "object" && value !== null && !Array.isArray(value);
}

// src/guard/search.ts
import { readdirSync as readdirSync3 } from "node:fs";
import { join as join2 } from "node:path";
var MAX_ALTERNATIVES = 512, MAX_ENTRIES = 1e4;
function isSafePattern(pattern, platform = process.platform) {
  if (typeof pattern != "string" || pattern.trim() === "" || pattern.includes("\0") || platform !== "win32" && pattern.includes("\\")) return !1;
  let plain = pattern.replaceAll("\\", "/");
  if (/[?*+@!]\(/.test(plain) || /\[[^\]]*[./][^\]]*\]/.test(plain)) return !1;
  let alternatives = expandBraces(plain);
  return alternatives === null ? !1 : alternatives.every(
    (whole) => (
      // Grep splits its glob at spaces and commas, so each piece is judged as a pattern of its own.
      [whole, ...whole.split(/[\s,]+/)].every((piece) => {
        let bare = piece.trim().replace(/^!+/, "");
        return !/^([/~]|[A-Za-z]:)/.test(bare) && !bare.split("/").includes("..");
      })
    )
  );
}
function expandBraces(pattern) {
  let done = [], open = [pattern];
  for (; open.length > 0; ) {
    let current = open.pop(), group = /\{([^{}]*)\}/.exec(current);
    if (group === null) {
      if (/[{}]/.test(current)) return null;
      done.push(current);
    } else {
      let before = current.slice(0, group.index), after = current.slice(group.index + group[0].length);
      for (let choice of (group[1] ?? "").split(",")) open.push(before + choice + after);
    }
    if (done.length + open.length > MAX_ALTERNATIVES) return null;
  }
  return done;
}
function mayHoldSecrets(directory, maxEntries = MAX_ENTRIES) {
  let waiting = [directory], seen = 0;
  try {
    for (let next = waiting.shift(); next !== void 0; next = waiting.shift())
      for (let entry of readdirSync3(next, { withFileTypes: !0 })) {
        if (seen += 1, seen > maxEntries || isSecretName(entry.name)) return !0;
        entry.isDirectory() && waiting.push(join2(next, entry.name));
      }
  } catch {
    return !0;
  }
  return !1;
}

// src/guard/run.ts
var FAILED = "ReachPath's safety check failed. Run /plugin and disable ReachPath to continue without it.", QUESTION = "ReachPath question in progress: only reading in the shared folders is allowed. Answer with task_finish, or use /reachpath:stop.", SEARCH = "ReachPath question in progress: this folder is too large to check or holds files that may not be searched. Search a subfolder, or use Glob and Read.", CLOSING = "This ReachPath question was handed over. Its limits end with this turn: stop here.", UNREADABLE = "ReachPath's guard state cannot be read, so only task_release is allowed. Use /reachpath:stop, or start a new session.", accepting = (id) => `ReachPath task ${id} is being accepted: only ReachPath tools are allowed. Accept it again, or use /reachpath:stop to leave.`, busy = (id) => `This window already has ReachPath task ${id}. Finish or release it first.`, TASK_ID = /^[A-Za-z0-9_-]{1,64}$/, GONE = /* @__PURE__ */ new Set([
  "task_closed",
  "task_expired",
  "task_taken",
  "not_found",
  "access_revoked",
  "key_invalid",
  "session_not_connected",
  "client_too_old"
]);
function runGuard(command, input2, env, hostPid) {
  try {
    let context = { data: env.CLAUDE_PLUGIN_DATA ?? "", project: env.CLAUDE_PROJECT_DIR || void 0, hostPid };
    switch (command) {
      case "pre": {
        let reason = pre(parseToolCall(input2, "PreToolUse"), context);
        return { code: 0, stdout: reason === null ? "" : deny(reason), stderr: "" };
      }
      case "post":
        post(parseToolCall(input2, "PostToolUse"), context);
        break;
      case "post-failure":
        postFailure(parseToolCall(input2, "PostToolUseFailure"), context);
        break;
      case "permission":
        setWaiting(parseHook(input2, "PermissionRequest").session_id, context, !0);
        break;
      case "stop":
        stop(input2, context);
        break;
      case "end":
        deleteGuardState(context.data, parseHook(input2, "SessionEnd").session_id);
        break;
      default:
        return { code: 2, stdout: "", stderr: FAILED };
    }
    return { code: 0, stdout: "", stderr: "" };
  } catch {
    return command === "pre" ? { code: 2, stdout: "", stderr: FAILED } : { code: 1, stdout: "", stderr: `ReachPath guard: ${command} failed.` };
  }
}
function deny(reason) {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
  });
}
function pre(call, context) {
  if (call.own === "task_accept") return preAccept(call, context);
  let read = readGuardState(context.data, call.session_id);
  if (read.status === "none") return null;
  if (read.status === "unreadable") return call.own === "task_release" ? null : UNREADABLE;
  if (turnIsOver(call, read.state))
    return isSubagent(call.raw) || updateGuardState(context.data, call.session_id, (again) => again.status === "ok" && turnIsOver(call, again.state) ? null : void 0), null;
  if (read.state.waiting)
    try {
      setWaiting(call.session_id, context, !1);
    } catch {
    }
  return decide(call, read.state, context.project ?? call.cwd);
}
function preAccept(call, context) {
  let id = call.tool_input.task_id;
  if (typeof id != "string" || !TASK_ID.test(id)) return "This is not a ReachPath task id. Use one from tasks_list.";
  let refusal = null;
  return updateGuardState(context.data, call.session_id, (read) => {
    if (read.status === "unreadable") {
      refusal = UNREADABLE;
      return;
    }
    if (read.status === "none" || turnIsOver(call, read.state)) return newState("accepting", id, [], call, context);
    if (read.state.state === "closing") refusal = CLOSING;
    else if (read.state.task_id !== id) refusal = read.state.state === "accepting" ? accepting(read.state.task_id) : busy(read.state.task_id);
    else return { ...read.state, permission_mode: call.permission_mode, updated_at: now() };
  }), refusal;
}
function decide(call, state, project) {
  switch (state.state) {
    case "task":
      return null;
    case "accepting":
      return call.own !== null && filesAllowed(call, [], project) ? null : accepting(state.task_id);
    case "question":
      return checkQuestion(call, state.read_roots, project);
    case "closing":
      return checkQuestion(call, state.read_roots, project) === null ? null : CLOSING;
  }
}
function checkQuestion(call, roots, project) {
  if (call.own !== null) return filesAllowed(call, roots, project) ? null : QUESTION;
  let input2 = call.tool_input, within = (path) => checkPath(path, { cwd: call.cwd, roots });
  switch (call.tool_name) {
    case "ToolSearch":
      return null;
    case "Read":
      return within(input2.file_path).ok ? null : QUESTION;
    case "Glob":
      return within(input2.path === void 0 ? call.cwd : input2.path).ok && isSafePattern(input2.pattern) ? null : QUESTION;
    case "Grep": {
      let mode = input2.output_mode;
      if (mode !== void 0 && mode !== "files_with_matches" && mode !== "count" || input2.glob !== void 0 && !isSafePattern(input2.glob)) return QUESTION;
      let target = within(input2.path === void 0 ? call.cwd : input2.path);
      return target.ok ? statSync2(target.realPath).isDirectory() && mayHoldSecrets(target.realPath) ? SEARCH : null : QUESTION;
    }
    default:
      return QUESTION;
  }
}
function filesAllowed(call, roots, project) {
  let files = call.tool_input.files;
  return call.own !== "task_finish" || files === void 0 ? !0 : Array.isArray(files) && files.every((file) => checkPath(file, { cwd: project, roots }).ok);
}
function post(call, context) {
  let result = parseToolResult(call.raw.tool_response);
  if (result?.ok === !1) return failed(call, context, result.code);
  call.own === "task_accept" ? accepted(call, context, result) : (call.own === "task_finish" || call.own === "task_release") && handedOver(call, context);
}
function postFailure(call, context) {
  failed(call, context, parseToolResult(call.raw.error)?.code);
}
function accepted(call, context, result) {
  let id = String(call.tool_input.task_id);
  updateGuardState(context.data, call.session_id, (read) => {
    if (read.status !== "unreadable")
      return result?.kind === "task" ? read.status === "none" || read.state.task_id === id && (read.state.state === "accepting" || read.state.state === "task") ? newState("task", id, [], call, context) : void 0 : newState("question", id, readRoots(result?.read_roots, context.project ?? call.cwd), call, context);
  });
}
function failed(call, context, code) {
  call.own === "task_accept" ? updateGuardState(
    context.data,
    call.session_id,
    (read) => read.status === "ok" && read.state.state === "accepting" && read.state.task_id === call.tool_input.task_id ? null : void 0
  ) : (call.own === "task_release" || call.own === "task_finish" && typeof code == "string" && GONE.has(code)) && handedOver(call, context);
}
function handedOver(call, context) {
  let id = call.tool_input.task_id;
  updateGuardState(context.data, call.session_id, (read) => {
    if (read.status !== "none") {
      if (read.status === "unreadable") return call.own === "task_release" ? newState("closing", String(id), [], call, context) : void 0;
      if (read.state.task_id === id)
        return read.state.state === "task" ? null : { ...read.state, state: "closing", waiting: !1, updated_at: now() };
    }
  });
}
function stop(input2, context) {
  let { session_id, raw } = parseHook(input2, "Stop");
  isSubagent(raw) || readGuardState(context.data, session_id).status === "ok" && updateGuardState(context.data, session_id, (read) => {
    if (read.status === "ok") {
      if (read.state.state === "closing") {
        let ended_prompt = promptId(raw);
        return ended_prompt === "" ? null : { ...read.state, ended_prompt, waiting: !1, updated_at: now() };
      }
      return read.state.waiting ? { ...read.state, waiting: !1, updated_at: now() } : void 0;
    }
  });
}
function turnIsOver(call, state) {
  return state.state === "closing" && state.ended_prompt !== "" && call.prompt_id !== "" && call.prompt_id !== state.ended_prompt;
}
function isSubagent(raw) {
  return typeof raw.agent_id == "string" && raw.agent_id !== "";
}
function setWaiting(sessionId, context, waiting) {
  readGuardState(context.data, sessionId).status === "ok" && updateGuardState(
    context.data,
    sessionId,
    (read) => read.status === "ok" && read.state.waiting !== waiting ? { ...read.state, waiting, updated_at: now() } : void 0
  );
}
function readRoots(value, project) {
  return Array.isArray(value) ? value.map((root) => checkPath(root, { cwd: project, roots: [project] })).flatMap((result) => result.ok ? [result.realPath] : []) : [];
}
function newState(state, id, roots, call, context) {
  return {
    v: GUARD_VERSION,
    state,
    task_id: id,
    read_roots: roots,
    permission_mode: permissionMode(call.raw),
    updated_at: now(),
    waiting: !1,
    host_pid: context.hostPid,
    ended_prompt: ""
  };
}
function now() {
  return (/* @__PURE__ */ new Date()).toISOString();
}

// src/guard.ts
var input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => input += chunk);
process.stdin.on("error", () => finish(""));
process.stdin.on("end", () => finish(input));
function finish(text) {
  let { CLAUDE_PLUGIN_DATA, CLAUDE_PROJECT_DIR } = process.env, outcome = runGuard(process.argv[2], text, { CLAUDE_PLUGIN_DATA, CLAUDE_PROJECT_DIR }, process.ppid);
  process.exitCode = outcome.code, outcome.stdout !== "" && process.stdout.write(outcome.stdout), outcome.stderr !== "" && process.stderr.write(`${outcome.stderr}
`);
}
