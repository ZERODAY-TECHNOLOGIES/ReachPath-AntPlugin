import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);

// src/guard/run.ts
import { statSync as statSync2 } from "node:fs";
import { basename } from "node:path";

// src/guard-state.ts
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
var GUARD_VERSION = 1, STATES = ["accepting", "question", "task", "closing"], DONE = "*", SESSION_ID = /^[A-Za-z0-9-]{1,64}$/, DAY_MS = 1440 * 60 * 1e3, MAX_AGE_MS = 7 * DAY_MS, SETTLED_MAX_AGE_MS = 90 * DAY_MS, LOCK_ABANDONED_MS = 1e4, LOCK_WAIT_MS = 3e3;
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
  let { state, task_id, read_roots, permission_mode, updated_at, waiting = !1, host_pid = 0, ended_prompt = "", host_left = !1, others: others2 = {}, accept_calls = [], answer_calls = [] } = raw;
  return !STATES.some((name) => name === state) || typeof task_id != "string" || !isTextList(read_roots) || !isTextList(accept_calls) || !isTextList(answer_calls) || typeof permission_mode != "string" || typeof updated_at != "string" || typeof waiting != "boolean" || typeof host_pid != "number" || typeof ended_prompt != "string" || typeof host_left != "boolean" || !isTextMap(others2) ? { status: "unreadable", reason: "corrupt" } : {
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
      ended_prompt,
      host_left,
      others: others2,
      accept_calls,
      answer_calls
    }
  };
}
function writeGuardState(dataDir, sessionId, state) {
  writeWhole(dataDir, guardFile(dataDir, sessionId), state);
}
function writeWhole(dataDir, target, value) {
  mkdirSync(guardDir(dataDir), { recursive: !0, mode: 448 });
  let temporary = `${target}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 384 }), retryWhileHeld(() => renameSync(temporary, target));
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
function listGuardStates(dataDir) {
  let names;
  try {
    names = readdirSync(guardDir(dataDir));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    let sessionId = name.endsWith(".json") ? name.slice(0, -5) : "";
    if (!isSessionId(sessionId)) return [];
    let read = readGuardState(dataDir, sessionId);
    return read.status === "ok" ? [{ sessionId, state: read.state }] : [];
  });
}
function readHistory(dataDir, sessionId) {
  try {
    let raw = JSON.parse(readFileSync(historyFile(dataDir, sessionId), "utf8"));
    return {
      tasks: isTextList(raw?.tasks) ? raw.tasks : [],
      left: isTextList(raw?.left) ? raw.left : [],
      start: typeof raw?.start == "string" ? raw.start : "",
      checked: raw?.checked === !0,
      risky: raw?.risky === !0,
      waited: typeof raw?.waited == "string" ? raw.waited : "",
      ended: raw?.ended === !0
    };
  } catch {
    return { tasks: [], left: [], start: "", checked: !1, risky: !1, waited: "", ended: !1 };
  }
}
function updateHistory(dataDir, sessionId, change) {
  writeWhole(dataDir, historyFile(dataDir, sessionId), { ...readHistory(dataDir, sessionId), ...change });
}
function listLeftBehind(dataDir) {
  let names;
  try {
    names = readdirSync(guardDir(dataDir));
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith(".seen")).map((name) => name.slice(0, -5)).filter((sessionId) => isSessionId(sessionId) && readHistory(dataDir, sessionId).left.length > 0);
}
function historyFile(dataDir, sessionId) {
  return guardFile(dataDir, sessionId).replace(/json$/, "seen");
}
var modeFile = (dataDir, sessionId) => guardFile(dataDir, sessionId).replace(/json$/, "mode");
function readModeNote(path) {
  try {
    let { permission_mode, host_pid, updated_at } = JSON.parse(readFileSync(path, "utf8"));
    return typeof permission_mode != "string" || typeof host_pid != "number" || typeof updated_at != "string" || Number.isNaN(Date.parse(updated_at)) ? null : { permission_mode, host_pid, updated_at };
  } catch {
    return null;
  }
}
function writePermissionMode(dataDir, sessionId, now2) {
  let path = modeFile(dataDir, sessionId), before = now2.begins ? null : readModeNote(path);
  if (before?.permission_mode === now2.permissionMode && before.host_pid === now2.hostPid || readHistory(dataDir, sessionId).ended) return;
  let note = { permission_mode: now2.permissionMode, host_pid: now2.hostPid, updated_at: (/* @__PURE__ */ new Date()).toISOString() };
  writeWhole(dataDir, path, note), readHistory(dataDir, sessionId).ended && rmSync(path, { force: !0 });
}
function endPermissionMode(dataDir, sessionId) {
  let path = modeFile(dataDir, sessionId);
  if (existsSync(path))
    try {
      updateHistory(dataDir, sessionId, { ended: !0 });
    } finally {
      rmSync(path, { force: !0 });
    }
}
var CALL_MAX_AGE_MS = 600 * 1e3;
function isRunning(pid) {
  if (pid <= 0) return !1;
  try {
    return process.kill(pid, 0), !0;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}
function stillLimited(others2) {
  return Object.fromEntries(Object.entries(others2).filter(([pid, ended]) => ended !== DONE && isRunning(Number(pid))));
}
function dropOtherSessions(dataDir, options) {
  let { taskId, keepSession, hostPid } = options;
  if (hostPid <= 0) return;
  let matches = (state) => state.task_id === taskId && state.host_pid === hostPid;
  for (let { sessionId, state } of listGuardStates(dataDir))
    sessionId === keepSession || !matches(state) || updateGuardState(dataDir, sessionId, (read) => {
      if (!(read.status !== "ok" || !matches(read.state))) {
        if (Object.keys(stillLimited(read.state.others)).length > 0) return { ...read.state, host_left: !0 };
        if (read.state.state === "question" || read.state.state === "accepting") {
          let { tasks, left } = readHistory(dataDir, sessionId);
          updateHistory(dataDir, sessionId, {
            tasks: tasks.filter((id) => id !== taskId),
            left: [...left.filter((id) => id !== taskId), taskId]
          });
        }
        return null;
      }
    });
}
function isTextMap(value) {
  return typeof value == "object" && value !== null && !Array.isArray(value) && Object.values(value).every((item) => typeof item == "string");
}
function isTextList(value) {
  return Array.isArray(value) && value.every((item) => typeof item == "string");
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
  if (/^[\\/]{2}/.test(realPath)) return refuse("network");
  let roots = options.roots.flatMap((root) => realRoot(root, path, fs)).filter((root) => isInside(realPath, root, platform));
  if (roots.length === 0) return refuse("outside");
  let depth = Math.min(...roots.map((root) => segments(root, platform).length)), below = segments(realPath, platform).slice(depth), typed = path.isAbsolute(input2) ? belowAny([...roots, ...options.roots, options.cwd], asked, platform) : [input2], isSecret = (parts) => parts.some((part, index) => isSecretName(part, index < parts.length - 1 || isTokens(part) && isFolder(realPath, fs)));
  return [below, typed.flatMap((part) => part.split(/[\\/]/))].some(isSecret) || hidesBehindShortName(realPath, below.length, path, platform, fs) ? refuse("secret") : { ok: !0, realPath };
}
function isInside(realPath, realRoot2, platform = process.platform) {
  let inner = segments(realPath, platform).map((part) => comparable(part, platform)), outer = segments(realRoot2, platform).map((part) => comparable(part, platform));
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
]), SECRET_STARTS = [".env", "id_", "credentials", "secrets", ".credentials", ".secrets"], SECRET_WORD = /(^|[._-])(secrets?|credentials?)([._-]|$)/, SECRET_FILE = /^env[._-]|(^|[._-])(tokens?|passwords?|passwd|htpasswd|api[._-]?keys?|service[._-]?accounts?([._-]?keys?)?)([._-]|$)/, CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|css|scss|sass|less|vue|svelte|html|go|py|rb|rs|java|kt|swift|cs|c|cc|cpp|h|hpp|php|dart|scala)$/, SECRET_ENDS = [".env", ".pem", ".key", ".pfx", ".p12", ".kdbx", ".ppk", ".jks", ".keystore"];
function plainName(name) {
  return name.normalize("NFKC").replace(new RegExp("\\p{Default_Ignorable_Code_Point}", "gu"), "").toLowerCase().replace(/[. ]+$/, "");
}
function isTokens(name) {
  return plainName(name) === "tokens";
}
function isFolder(realPath, fs) {
  try {
    return fs.list(realPath), !0;
  } catch {
    return !1;
  }
}
function isSecretName(name, isDirectory = !1) {
  let plain = plainName(name);
  return isDirectory && plain === "tokens" ? !1 : SECRET_NAMES.has(plain) || SECRET_WORD.test(plain) || SECRET_FILE.test(plain) && !CODE.test(plain) || plain.includes(".env.") || SECRET_STARTS.some((start2) => plain.startsWith(start2)) || SECRET_ENDS.some((end2) => plain.endsWith(end2));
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
function realRoot(root, path, fs) {
  if (!path.isAbsolute(root)) return [];
  try {
    return [fs.realpath(root)];
  } catch {
    return [];
  }
}
function belowAny(folders, asked, platform) {
  let folder = folders.find((candidate) => isInside(asked, candidate, platform));
  return segments(asked, platform).slice(folder === void 0 ? 0 : segments(folder, platform).length);
}
function hidesBehindShortName(realPath, levels, path, platform, fs) {
  for (let at = realPath, level = 0; level < levels; at = path.dirname(at), level += 1)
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
var OWN_PREFIX = "mcp__plugin_reachpath_reachpath__", OWN_TOOLS = /* @__PURE__ */ new Set([
  "tasks_list",
  "task_accept",
  "task_progress",
  "task_ask",
  "task_answers",
  "task_finish",
  "task_release",
  "crm_search",
  "crm_get",
  "project_search",
  "project_tasks_list",
  "project_task_get"
]), PROJECT_READS = /* @__PURE__ */ new Set(["project_tasks_list", "project_task_get"]), readsProjects = (call) => call.own !== null && PROJECT_READS.has(call.own);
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
  let short = name.startsWith(OWN_PREFIX) ? name.slice(OWN_PREFIX.length) : "";
  if (!OWN_TOOLS.has(short)) return null;
  if ("mcp_server" in raw) {
    let server = raw.mcp_server;
    if (!isRecord(server) || server.source !== "plugin" || server.name !== "plugin:reachpath:reachpath") return null;
  }
  return short;
}
function isSubagent(raw) {
  return typeof raw.agent_id == "string" && raw.agent_id !== "";
}
var GONE = /* @__PURE__ */ new Set([
  "task_closed",
  "task_expired",
  "task_taken",
  "not_found",
  "access_revoked",
  "key_invalid",
  "session_not_connected",
  "client_too_old"
]);
function endsTask(own, code) {
  return own === "task_release" || own === "task_finish" && typeof code == "string" && GONE.has(code);
}
function parseToolResult(response) {
  let content = response;
  if (isRecord(content) && (content = content.content), Array.isArray(content)) {
    let only = content.length === 1 ? content[0] : null;
    content = isRecord(only) && only.type === "text" ? only.text : null;
  }
  return typeof content != "string" ? null : parseRecord(content) ?? parseRecord(content.split(`
`, 1)[0] ?? "");
}
function parseRecord(text) {
  try {
    let value = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}
function isRecord(value) {
  return typeof value == "object" && value !== null && !Array.isArray(value);
}

// src/guard/transcript.ts
import { readFileSync as readFileSync2 } from "node:fs";
var compactNote = (taskId) => `ReachPath question ${taskId} is still open in this conversation. Its limits still apply. Answer with task_finish.`, COMPACT_NOTE = /^ReachPath question ([A-Za-z0-9_-]{1,64}) is still open in this conversation\./;
function readTranscript(path) {
  if (typeof path != "string" || path === "") return "unreadable";
  try {
    return readFileSync2(path);
  } catch (error) {
    return error.code === "ENOENT" ? "missing" : "unreadable";
  }
}
function callResult(transcript, toolUseId, from = 0) {
  for (let { entry } of linesWith(transcript, [toolUseId], from))
    for (let block of blocks(entry))
      if (!(block.type !== "tool_result" || block.tool_use_id !== toolUseId))
        return { status: block.is_error === !0 ? "error" : "ok", answer: parseToolResult(block.content) };
  return { status: "pending" };
}
function findOpenQuestion(transcript, elsewhere, copy) {
  let open = /* @__PURE__ */ new Map(), known = /* @__PURE__ */ new Set(), accepted2 = !1, add = (taskId, answer) => {
    open.delete(taskId), open.set(taskId, { taskId, answer }), known.add(taskId);
  };
  for (let { entry, end: end2 } of linesWith(transcript, [OWN_PREFIX, "ReachPath question", '"isCompactSummary":true'])) {
    if (entry.isCompactSummary === !0) {
      let text = JSON.stringify(entry.message ?? ""), named = elsewhere.find((id) => text.includes(id) && !known.has(id)), unnamed = !copy || accepted2 || !/reachpath/i.test(text) ? void 0 : elsewhere.find((id) => !known.has(id)), carried = named ?? unnamed;
      carried !== void 0 && add(carried, null);
      continue;
    }
    for (let taskId of notedTasks(entry)) open.has(taskId) || add(taskId, null);
    for (let block of blocks(entry)) {
      let { type, name, input: input2, id } = block;
      if (type !== "tool_use" || typeof name != "string" || !name.startsWith(OWN_PREFIX) || !isRecord(input2)) continue;
      let own = name.slice(OWN_PREFIX.length), taskId = input2.task_id;
      if (typeof taskId != "string" || !["task_accept", "task_finish", "task_release"].includes(own)) continue;
      own === "task_accept" && (accepted2 = !0);
      let result = callResult(transcript, String(id), end2);
      if (result.status === "pending") continue;
      let ok = result.status === "ok" && result.answer?.ok !== !1;
      own === "task_accept" ? ok && result.answer?.kind !== "task" && add(taskId, result.answer) : (ok || result.answer !== null && endsTask(own, result.answer.code)) && (open.delete(taskId), known.add(taskId));
    }
  }
  return [...open.values()].at(-1) ?? null;
}
function notedTasks(entry) {
  let attachment = entry.attachment;
  return entry.type !== "attachment" || !isRecord(attachment) ? [] : attachment.type !== "hook_additional_context" || attachment.hookEvent !== "SessionStart" ? [] : [attachment.content].flat().flatMap((text) => {
    let id = typeof text == "string" ? COMPACT_NOTE.exec(text)?.[1] : void 0;
    return id === void 0 ? [] : [id];
  });
}
function holdsPrompt(transcript, promptId2) {
  for (let { entry } of linesWith(transcript, [promptId2])) if (entry.promptId === promptId2) return !0;
  return !1;
}
function* linesWith(transcript, texts, from = 0) {
  let next = texts.map((text) => text === "" ? -1 : transcript.indexOf(text, from));
  for (; ; ) {
    let hits = next.filter((hit2) => hit2 !== -1);
    if (hits.length === 0) return;
    let hit = Math.min(...hits), start2 = transcript.lastIndexOf(10, hit) + 1, newline = transcript.indexOf(10, hit), end2 = newline === -1 ? transcript.length : newline;
    try {
      let entry = JSON.parse(transcript.toString("utf8", start2, end2));
      isRecord(entry) && (yield { entry, end: end2 });
    } catch {
    }
    texts.forEach((text, i) => {
      let at = next[i];
      at !== -1 && at < end2 && (next[i] = transcript.indexOf(text, end2));
    });
  }
}
function blocks(entry) {
  let message = entry.message, content = isRecord(message) ? message.content : null;
  return Array.isArray(content) ? content.filter(isRecord) : [];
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
        if (seen += 1, seen > maxEntries || isSecretName(entry.name, entry.isDirectory())) return !0;
        entry.isDirectory() && waiting.push(join2(next, entry.name));
      }
  } catch {
    return !0;
  }
  return !1;
}

// src/guard/run.ts
var HISTORY_WAIT_MS = 1500, FAILED = "ReachPath's safety check failed. Run /plugin and disable ReachPath to continue without it.", QUESTION = "ReachPath question in progress: only reading in the shared folders is allowed. Answer with task_finish, or use /reachpath:stop.", SEARCH = "ReachPath question in progress: this folder is too large to check or holds files that may not be searched. Search a subfolder, or use Glob and Read.", CLOSING = "This ReachPath question was handed over. Its limits end with this turn: stop here.", UNREADABLE = "ReachPath's guard state cannot be read, so it cannot tell what is allowed. Use /reachpath:stop, or start a new session.", ELSEWHERE = "This conversation is also open in another window, which still has the last ReachPath question in front of it. Close that window first, or start a new session.", unchecked = (source) => "ReachPath cannot read this conversation, so it cannot tell whether a question is open in it. Use /reachpath:stop, or start a new session." + // A copy keeps the text, so this helps only the next ones. A second window on that conversation is the last resort.
(source === void 0 ? "" : ` Another conversation still holds a question. To keep this from coming back, the user can answer it or type /reachpath:stop in the window where it is open. If no window has it open, claude --resume ${source} in a terminal opens it.`), accepting = (id) => `ReachPath task ${id} is being accepted: only ReachPath tools for tasks and companies are allowed. Accept it again, or use /reachpath:stop to leave.`, busy = (id) => `This window already has ReachPath task ${id}. Finish or release it first.`, TASK_ID = /^[A-Za-z0-9_-]{1,64}$/, UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, NO_ID = "?";
function runGuard(command, input2, env, hostPid, historyWaitMs = HISTORY_WAIT_MS) {
  try {
    let context = { data: env.CLAUDE_PLUGIN_DATA ?? "", project: env.CLAUDE_PROJECT_DIR || void 0, hostPid, historyWaitMs };
    switch (command) {
      case "start":
        return { code: 0, stdout: start(parseHook(input2, "SessionStart"), context), stderr: "" };
      case "prompt":
        rememberMode(parseHook(input2, "UserPromptSubmit"), context);
        break;
      case "pre": {
        let call = parseToolCall(input2, "PreToolUse"), reason = pre(call, context);
        return rememberMode(call, context), { code: 0, stdout: reason === null ? "" : deny(reason), stderr: "" };
      }
      case "post":
        post(parseToolCall(input2, "PostToolUse"), context);
        break;
      case "post-failure":
        postFailure(parseToolCall(input2, "PostToolUseFailure"), context);
        break;
      case "permission": {
        let hook = parseHook(input2, "PermissionRequest");
        rememberMode(hook, context), setWaiting(hook.session_id, context, !0);
        break;
      }
      case "stop": {
        let hook = parseHook(input2, "Stop");
        rememberMode(hook, context), stop(hook, context);
        break;
      }
      case "end":
        end(parseHook(input2, "SessionEnd").session_id, context);
        break;
      default:
        return { code: 1, stdout: "", stderr: FAILED };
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
function rememberMode({ session_id, raw }, context, begins = !1) {
  if (!isSubagent(raw))
    try {
      writePermissionMode(context.data, session_id, { permissionMode: permissionMode(raw), hostPid: context.hostPid, begins });
    } catch {
    }
}
function pre(call, context) {
  let refusal = checkHistory(call, context);
  if (refusal !== null) return refusal;
  if (goOn(call, context), settleAccept(call, context), call.own === "task_accept") return preAccept(call, context);
  let read = readGuardState(context.data, call.session_id);
  if (read.status === "none") return null;
  if (read.status === "unreadable") return leadsOut(call) ? null : UNREADABLE;
  let state = seenBy(context.hostPid, read.state);
  if (turnIsOver(call, state))
    return isSubagent(call.raw) || updateGuardState(context.data, call.session_id, (again) => {
      if (again.status !== "ok") return;
      let mine = seenBy(context.hostPid, again.state);
      if (turnIsOver(call, mine))
        return updateHistory(context.data, call.session_id, { checked: !0 }), withoutLimits(mine);
    }), null;
  state.ended_prompt === NO_ID && call.prompt_id !== "" && !isSubagent(call.raw) && updateGuardState(context.data, call.session_id, (again) => {
    if (again.status !== "ok") return;
    let mine = seenBy(context.hostPid, again.state);
    return mine.ended_prompt === NO_ID ? { ...mine, ended_prompt: call.prompt_id } : void 0;
  });
  let permission_mode = isSubagent(call.raw) ? state.permission_mode : call.permission_mode;
  if (state.waiting || state !== read.state || state.permission_mode !== permission_mode)
    try {
      updateGuardState(
        context.data,
        call.session_id,
        (again) => again.status === "ok" ? { ...seenBy(context.hostPid, again.state), waiting: !1, permission_mode, updated_at: now() } : void 0
      );
    } catch {
    }
  return call.own === "task_answers" && noteAnswersCall(call, context, "starts"), decide(call, state, context.project ?? call.cwd);
}
function noteAnswersCall(call, context, event) {
  try {
    updateGuardState(context.data, call.session_id, (read) => {
      if (read.status !== "ok" || read.state.task_id !== call.tool_input.task_id) return;
      let answer_calls = read.state.answer_calls.filter((id) => id !== callId(call));
      return { ...read.state, answer_calls: event === "starts" ? [...answer_calls, callId(call)] : answer_calls, updated_at: now() };
    });
  } catch {
  }
}
function start(hook, context) {
  let { session_id, raw } = hook, source = raw.source;
  if (source === "compact") {
    let read = readGuardState(context.data, session_id);
    return read.status !== "ok" || read.state.state !== "accepting" && read.state.state !== "question" ? "" : JSON.stringify({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: compactNote(read.state.task_id) }
    });
  }
  return updateGuardState(context.data, session_id, (read) => {
    let isNew = source === "startup" || source === "clear", before = readHistory(context.data, session_id), isStillFork = source === "resume" && before.start === "fork" && !before.checked;
    return updateHistory(context.data, session_id, {
      start: isStillFork ? "fork" : typeof source == "string" ? source : "",
      checked: isNew,
      risky: !isNew && (isStillFork && before.risky || questionHolders(session_id, context).length > 0),
      waited: "",
      ended: !1
    }), read.status === "ok" ? openedBy(context.hostPid, read.state) : void 0;
  }), rememberMode(hook, context, !0), "";
}
function leadsOut(call) {
  return call.own === "tasks_list" || call.own === "task_release";
}
function checkHistory(call, context) {
  if (readGuardState(context.data, call.session_id).status !== "none") return null;
  let history = readHistory(context.data, call.session_id);
  if (history.checked) return null;
  let elsewhere = openElsewhere(call.session_id, context), sources = questionHolders(call.session_id, context), isRisky = history.risky || sources.length > 0, path = call.raw.transcript_path, source = sources.find((sessionId) => UUID.test(sessionId)), isOwnFile = !isSubagent(call.raw) || basename(String(path)) === `${call.session_id}.jsonl`, deadline = Date.now() + (history.waited === call.prompt_id && call.prompt_id !== "" ? 0 : context.historyWaitMs), transcript = readTranscript(path);
  for (; ; ) {
    let found = typeof transcript == "string" ? null : findOpenQuestion(transcript, elsewhere.map(({ state }) => state.task_id), history.start !== "resume");
    if (found && !history.tasks.includes(found.taskId)) {
      let roots = elsewhere.find(({ state }) => state.task_id === found.taskId)?.state.read_roots ?? readRoots(found.answer?.read_roots, context.project ?? call.cwd);
      return updateGuardState(
        context.data,
        call.session_id,
        (read) => read.status === "none" ? newState("question", found.taskId, roots, call, context) : void 0
      ), null;
    }
    if (typeof transcript != "string" && transcript.length > 0 && (call.prompt_id === "" || holdsPrompt(transcript, call.prompt_id)) && isOwnFile)
      return noteHistory(call, context, { checked: !0, ...found === null ? { left: [] } : {} }), null;
    if (history.start === "" && !isRisky || leadsOut(call)) return null;
    let before = size(transcript);
    do {
      if (Date.now() >= deadline) return notWhole(call, context, transcript, { isRisky, source, isOwnFile, holdsNone: found === null });
      sleep(20), transcript = readTranscript(path);
    } while (size(transcript) === before);
  }
}
function notWhole(call, context, transcript, { isRisky, source, isOwnFile, holdsNone }) {
  let { start: start2 } = readHistory(context.data, call.session_id), isSearched = typeof transcript != "string" && isOwnFile;
  return (isSearched ? isRisky && start2 !== "resume" : isRisky || transcript !== "missing" || start2 !== "fork") ? (noteHistory(call, context, { waited: call.prompt_id }), unchecked(source)) : (noteHistory(call, context, isOwnFile ? { checked: !0, ...isSearched && start2 === "resume" && holdsNone ? { left: [] } : {} } : { waited: call.prompt_id }), null);
}
function noteHistory(call, context, change) {
  try {
    updateGuardState(context.data, call.session_id, () => {
      updateHistory(context.data, call.session_id, change);
    });
  } catch {
  }
}
var size = (transcript) => typeof transcript == "string" ? -1 : transcript.length;
function mayCarryQuestion(call, context) {
  let { checked, start: start2 } = readHistory(context.data, call.session_id);
  return !checked && (start2 !== "" || openElsewhere(call.session_id, context).length > 0);
}
function openElsewhere(ownSession, context) {
  return listGuardStates(context.data).filter(
    ({ sessionId, state }) => sessionId !== ownSession && state.state !== "task" && state.ended_prompt === ""
  );
}
function questionHolders(ownSession, context) {
  let left = listLeftBehind(context.data).filter((sessionId) => sessionId !== ownSession);
  return [...openElsewhere(ownSession, context).map(({ sessionId }) => sessionId), ...left];
}
function goOn(call, context) {
  if (call.own === null || call.own === "task_accept" || call.own === "task_release") return;
  let id = call.tool_input.task_id;
  if (typeof id != "string" || readGuardState(context.data, call.session_id).status !== "none") return;
  let before = openElsewhere(call.session_id, context).find(({ state }) => state.task_id === id && state.host_pid === context.hostPid);
  before && updateGuardState(
    context.data,
    call.session_id,
    (read) => read.status === "none" ? newState("question", id, before.state.read_roots, call, context) : void 0
  );
}
function settleAccept(call, context) {
  let before = readGuardState(context.data, call.session_id);
  if (before.status !== "ok" || before.state.state !== "accepting" || before.state.accept_calls.length === 0) return;
  let transcript = readTranscript(call.raw.transcript_path);
  typeof transcript != "string" && updateGuardState(context.data, call.session_id, (read) => {
    if (read.status !== "ok" || read.state.state !== "accepting") return;
    let results = read.state.accept_calls.map((id) => ({ id, result: callResult(transcript, id) })), waiting = results.filter(({ result }) => result.status === "pending").map(({ id }) => id);
    for (let { result } of results)
      if (result.status === "ok") return acceptedState(read.state.task_id, result.answer, call, context, waiting, read);
    return results.length > 0 && waiting.length === 0 ? null : void 0;
  });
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
    let fresh = () => ({ ...newState("accepting", id, [], call, context), accept_calls: [callId(call)] });
    if (read.status === "none") return fresh();
    let state = seenBy(context.hostPid, read.state);
    if (turnIsOver(call, state)) {
      if (withoutLimits(state) === null) return fresh();
      refusal = ELSEWHERE;
    } else if (state.state === "closing") refusal = CLOSING;
    else if (state.task_id !== id) refusal = state.state === "accepting" ? accepting(state.task_id) : busy(state.task_id);
    else return { ...state, permission_mode: call.permission_mode, updated_at: now(), accept_calls: [...others(state, call), callId(call)] };
  }), refusal;
}
function callId(call) {
  let id = call.raw.tool_use_id;
  return typeof id == "string" ? id : "";
}
function others(state, call) {
  return state.accept_calls.filter((id) => id !== callId(call));
}
function decide(call, state, project) {
  switch (state.state) {
    case "task":
      return null;
    case "accepting":
      return call.own !== null && !readsProjects(call) && filesAllowed(call, [], project) ? null : accepting(state.task_id);
    case "question":
      return checkQuestion(call, state.read_roots, project);
    case "closing":
      return !readsProjects(call) && checkQuestion(call, state.read_roots, project) === null ? null : CLOSING;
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
  if (call.own === "task_answers") return noteAnswersCall(call, context, "ends");
  let result = parseToolResult(call.raw.tool_response);
  if (result?.ok === !1) return failed(call, context, result.code);
  call.own === "task_accept" ? accepted(call, context, result) : (call.own === "task_finish" || call.own === "task_release") && handedOver(call, context);
}
function postFailure(call, context) {
  if (call.own === "task_answers") return noteAnswersCall(call, context, "ends");
  failed(call, context, parseToolResult(call.raw.error)?.code);
}
function accepted(call, context, result) {
  let id = String(call.tool_input.task_id);
  updateGuardState(context.data, call.session_id, (read) => {
    if (read.status === "unreadable") return;
    let waiting = read.status === "ok" && read.state.task_id === id ? others(read.state, call) : [];
    return result?.kind === "task" ? read.status === "none" || read.state.task_id === id && (read.state.state === "accepting" || read.state.state === "task") ? acceptedState(id, result, call, context, waiting, read) : void 0 : acceptedState(id, result, call, context, waiting, read);
  });
}
function acceptedState(id, result, call, context, waiting, before) {
  let isTask = result?.kind === "task", roots = isTask ? [] : readRoots(result?.read_roots, context.project ?? call.cwd), others2 = before.status === "ok" ? seenBy(context.hostPid, before.state).others : {};
  return { ...newState(isTask ? "task" : "question", id, roots, call, context), accept_calls: waiting, others: others2 };
}
function failed(call, context, code) {
  call.own === "task_accept" ? updateGuardState(context.data, call.session_id, (read) => {
    if (read.status !== "ok" || read.state.task_id !== call.tool_input.task_id) return;
    let accept_calls = others(read.state, call);
    return read.state.state === "accepting" && accept_calls.length === 0 ? null : { ...read.state, accept_calls, updated_at: now() };
  }) : endsTask(call.own, code) && handedOver(call, context);
}
function handedOver(call, context) {
  let id = String(call.tool_input.task_id), close = () => newState("closing", id, [], call, context);
  updateGuardState(context.data, call.session_id, (read) => {
    let { tasks, left } = readHistory(context.data, call.session_id), stays = read.status === "ok" ? left.filter((other) => other !== id) : call.own === "task_release" ? [] : left;
    if (stays.length < left.length && updateHistory(context.data, call.session_id, { left: stays }), read.status === "none") return call.own === "task_release" && mayCarryQuestion(call, context) ? close() : void 0;
    if (read.status === "unreadable") return call.own === "task_release" ? close() : void 0;
    if (read.state.task_id === id)
      return read.state.state === "task" ? null : (tasks.includes(id) || updateHistory(context.data, call.session_id, { tasks: [...tasks, id] }), { ...seenBy(context.hostPid, read.state), state: "closing", waiting: !1, updated_at: now() });
  }), dropOtherSessions(context.data, { taskId: id, keepSession: call.session_id, hostPid: context.hostPid });
}
function end(sessionId, context) {
  endPermissionMode(context.data, sessionId);
  let read = readGuardState(context.data, sessionId);
  if (read.status === "ok") {
    if (read.state.state === "task") return deleteGuardState(context.data, sessionId);
    updateGuardState(context.data, sessionId, (again) => again.status === "ok" ? closedBy(context.hostPid, again.state) : void 0, { waitMs: 500 });
  }
}
function stop({ session_id, raw }, context) {
  isSubagent(raw) || readGuardState(context.data, session_id).status === "ok" && updateGuardState(context.data, session_id, (read) => {
    if (read.status === "ok") {
      if (read.state.state === "closing") {
        let ended_prompt = promptId(raw) || NO_ID, mine = seenBy(context.hostPid, read.state), isLater = ended_prompt === NO_ID && mine.ended_prompt === NO_ID && raw.stop_hook_active === !1;
        return turnIsOver({ prompt_id: promptId(raw) }, mine) ? (updateHistory(context.data, session_id, { checked: !0 }), withoutLimits(mine)) : isLater ? withoutLimits(mine) : { ...mine, ended_prompt, waiting: !1, updated_at: now() };
      }
      return read.state.waiting ? { ...read.state, waiting: !1, updated_at: now() } : void 0;
    }
  });
}
function seenBy(pid, state) {
  if (state.host_pid === pid) return state.host_left ? { ...state, host_left: !1 } : state;
  if (!(pid in state.others) && ![state.host_pid, ...Object.keys(state.others).map(Number)].some(isRunning)) return { ...state, host_pid: pid, host_left: !1, others: {} };
  let { [pid]: ended_prompt = "", ...others2 } = state.others;
  return !state.host_left && state.host_pid > 0 && (others2[state.host_pid] = state.ended_prompt), { ...state, host_pid: pid, host_left: !1, ended_prompt, others: others2 };
}
function withoutLimits(state) {
  let others2 = stillLimited(state.others);
  return Object.keys(others2).length === 0 ? null : { ...state, ended_prompt: DONE, others: others2, updated_at: now() };
}
function openedBy(pid, state) {
  if (!(state.state !== "accepting" && state.state !== "question"))
    return pid === state.host_pid ? state.host_left ? { ...state, host_left: !1 } : void 0 : { ...state, others: { ...state.others, [pid]: "" } };
}
function closedBy(pid, state) {
  if (pid !== state.host_pid && !(pid in state.others)) return;
  if (state.state === "closing") {
    let mine = seenBy(pid, state), next = mine.ended_prompt === "" ? mine : withoutLimits(mine);
    return next && { ...next, host_left: !0 };
  }
  if (pid === state.host_pid) return { ...state, host_left: !0 };
  let { [pid]: _closed, ...others2 } = state.others;
  return { ...state, others: others2 };
}
function turnIsOver(call, state) {
  return state.state === "closing" && state.ended_prompt === DONE ? !0 : state.state === "closing" && !["", NO_ID].includes(state.ended_prompt) && call.prompt_id !== "" && call.prompt_id !== state.ended_prompt;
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
    ended_prompt: "",
    host_left: !1,
    others: {},
    accept_calls: [],
    answer_calls: []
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
