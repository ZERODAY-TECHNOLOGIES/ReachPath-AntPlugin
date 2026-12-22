// Files handed over with a task, and the file search for questions.
import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import type { Api } from "./api.ts";
import { paths, UploadResponse } from "./contract.ts";
import { compileGlob } from "./glob.ts";
import { checkHandover, checkPath, isSecretName, MAX_HANDOVER_BYTES, type PathRefusal } from "./paths.ts";

const REASONS: Record<PathRefusal, string> = {
  invalid: "only relative paths inside the project are accepted",
  network: "network paths are not accepted",
  stream: "this kind of path is not accepted",
  traversal: 'paths with ".." are not accepted',
  missing: "it was not found",
  outside: "it is outside the folders shared for this task",
  secret: "files that may hold keys or passwords are never sent",
  not_a_file: "it is not a regular file",
  too_large: `it is larger than ${MAX_HANDOVER_BYTES / 1024 / 1024} MB`,
};

export type OpenFile = { fd: number; size: number; name: string; key: string };

/** A file was refused. The message names it the way the model wrote it, never by its full path. */
export class FileRefused extends Error {
  constructor(file: string, reason: string) {
    const shown = isAbsolute(file) || win32.isAbsolute(file) ? win32.basename(basename(file)) : file;
    super(`"${shown.replace(/[\p{C}"]+/gu, " ").slice(0, 200)}" cannot be handed over: ${reason}. Nothing was sent.`);
  }
}

/** Checks and opens every file, or none. The caller closes them. */
export function openFiles(files: readonly string[], projectRoot: string, roots: readonly string[] | null): OpenFile[] {
  const opened: OpenFile[] = [];
  try {
    for (const file of files) {
      const result = checkHandover(file, roots ? { projectRoot, roots } : { projectRoot });
      if (!result.ok) throw new FileRefused(file, REASONS[result.reason]);
      opened.push({ fd: result.fd, size: result.size, name: result.name, key: relative(projectRoot, result.realPath) });
    }
    return opened;
  } catch (error) {
    closeFiles(opened);
    throw error;
  }
}

export function closeFiles(files: readonly OpenFile[]): void {
  for (const { fd } of files) closeSync(fd);
}

/** The hash and the upload use the same bytes, read once from the file that was checked. */
export async function uploadFile(
  api: Pick<Api, "upload">,
  taskId: string,
  file: OpenFile,
  sent: Map<string, string>,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = readAll(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const key = `${file.key}\0${sha256}`;
  const known = sent.get(key);
  if (known) return known;
  const form = new FormData();
  form.set("name", file.name);
  form.set("sha256", sha256);
  form.set("file", new Blob([bytes]), file.name);
  const { file_id } = await api.upload(paths.files(taskId), form, UploadResponse, { signal });
  sent.set(key, file_id);
  return file_id;
}

function readAll(file: OpenFile): Buffer<ArrayBuffer> {
  const bytes = Buffer.alloc(file.size);
  let at = 0;
  while (at < file.size) {
    const count = readSync(file.fd, bytes, at, file.size - at, at);
    if (count === 0) break;
    at += count;
  }
  return bytes.subarray(0, at);
}

const MAX_RESULTS = 200;
const MAX_VISITED = 50_000;
/** The server does nothing else during a search, so a large project gives a partial result. */
const MAX_SEARCH_MS = 3_000;
const MAX_SEARCHED_BYTES = 1024 * 1024;

/** Names of files inside the shared folders. Contents are searched but never returned. */
export function searchFiles(options: {
  pattern: string;
  text?: string | undefined;
  projectRoot: string;
  roots: readonly string[];
}): { files: string[]; truncated: boolean } {
  const { projectRoot, roots } = options;
  const matches = compileGlob(options.pattern) ?? (() => false);
  const text = options.text?.toLowerCase();
  const found = new Set<string>();
  let visited = 0;
  let truncated = false;
  const deadline = Date.now() + MAX_SEARCH_MS;

  const walk = (folder: string) => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      if (++visited > MAX_VISITED || found.size >= MAX_RESULTS || Date.now() > deadline) {
        truncated = true;
        return;
      }
      // Links are not followed: what they lead to is found in its own place, if it is shared.
      if (isSecretName(entry.name, entry.isDirectory()) || entry.name === "node_modules") continue;
      const full = join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const name = relative(projectRoot, full).split(sep).join("/");
        if (matches(name) && checkPath(full, { cwd: projectRoot, roots }).ok && (text === undefined || contains(full, text)))
          found.add(name);
      }
    }
  };

  for (const root of roots) {
    const checked = checkPath(root, { cwd: projectRoot, roots: [projectRoot] });
    if (checked.ok) walk(checked.realPath);
  }
  return { files: [...found], truncated };
}

function contains(file: string, text: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const bytes = Buffer.alloc(MAX_SEARCHED_BYTES);
    return bytes
      .subarray(0, readSync(fd, bytes, 0, bytes.length, 0))
      .toString("utf8")
      .toLowerCase()
      .includes(text);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function isSafePattern(pattern: string): boolean {
  return !pattern.split(/[\\/]/).includes("..") && !isAbsolute(pattern) && !win32.isAbsolute(pattern) && !pattern.startsWith("~");
}

export function resolveRoots(projectRoot: string, readRoots: readonly string[]): string[] {
  return readRoots.filter(isSafePattern).map((root) => resolve(projectRoot, root));
}
