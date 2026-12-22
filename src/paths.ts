// Decides whether a path may be read during a question, or handed over as a file.
// Refusals carry a short code, never the path, so they can be logged.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

export const MAX_HANDOVER_BYTES = 20 * 1024 * 1024;

export type PathRefusal =
  | "invalid"
  | "network"
  | "stream"
  | "traversal"
  | "missing"
  | "outside"
  | "secret"
  | "not_a_file"
  | "too_large";

export type PathResult = { ok: true; realPath: string } | { ok: false; reason: PathRefusal };

/** The two questions asked of the disk, replaceable so that Windows rules can be tested anywhere. */
export interface PathFs {
  /** The real path with links followed, as the system spells it. Throws when there is none. */
  realpath(path: string): string;
  /** The names in a folder. */
  list(directory: string): string[];
}

export interface CheckPathOptions {
  /** The folder relative paths start from; absolute. */
  cwd: string;
  /** Folders that may be read. None means nothing may. */
  roots: readonly string[];
  platform?: NodeJS.Platform;
  fs?: PathFs;
}

// The native variant asks the system itself, which also undoes short names, case and trailing dots on Windows.
const disk: PathFs = { realpath: (path) => realpathSync.native(path), list: (directory) => readdirSync(directory) };

export function checkPath(input: unknown, options: CheckPathOptions): PathResult {
  const platform = options.platform ?? process.platform;
  const fs = options.fs ?? disk;
  const path = platform === "win32" ? win32 : posix;

  const spelling = checkSpelling(input, platform);
  if (spelling !== null) return refuse(spelling);
  if (!path.isAbsolute(options.cwd)) return refuse("invalid");
  const asked = path.resolve(options.cwd, input as string);

  let realPath: string;
  try {
    realPath = fs.realpath(asked);
  } catch {
    return refuse("missing");
  }
  if (/^[\\/]{2}/.test(realPath)) return refuse("network");

  const roots = options.roots.flatMap((root) => realRoot(root, path, fs)).filter((root) => isInside(realPath, root, platform));
  if (roots.length === 0) return refuse("outside");
  // Only what lies below a root counts: the project itself may stand in a folder named like a secret.
  // With roots inside one another the outer one counts too, so a shared folder cannot lie in a secret one.
  // Split on both slashes everywhere: refusing an odd Linux name costs less than missing a secret.
  const depth = Math.min(...roots.map((root) => segments(root, platform).length));
  const below = segments(realPath, platform).slice(depth);
  const typed = path.isAbsolute(input as string) ? belowAny([...roots, ...options.roots, options.cwd], asked, platform) : [input as string];
  // Every name but the last is a folder.
  const isSecret = (parts: string[]) =>
    parts.some((part, index) => isSecretName(part, index < parts.length - 1 || (isTokens(part) && isFolder(realPath, fs))));
  if ([below, typed.flatMap((part) => part.split(/[\\/]/))].some(isSecret)) return refuse("secret");
  if (hidesBehindShortName(realPath, below.length, path, platform, fs)) return refuse("secret");
  return { ok: true, realPath };
}

export type HandoverResult =
  | { ok: true; fd: number; size: number; name: string; realPath: string }
  | { ok: false; reason: PathRefusal };

/**
 * Opens a file the window hands over. The caller hashes and uploads from `fd`, reading at most `size` bytes
 * from position 0, and closes it. While a question is active, pass its read roots as `roots`.
 */
export function checkHandover(input: unknown, options: { projectRoot: string; roots?: readonly string[] }): HandoverResult {
  if (typeof input === "string" && (posix.isAbsolute(input) || win32.isAbsolute(input)) && !/^[\\/]{2}/.test(input)) {
    return refuse("invalid");
  }
  const inProject = checkPath(input, { cwd: options.projectRoot, roots: [options.projectRoot] });
  if (!inProject.ok) return inProject;
  if (options.roots) {
    const inRoots = checkPath(input, { cwd: options.projectRoot, roots: options.roots });
    if (!inRoots.ok) return inRoots;
  }
  const { realPath } = inProject;

  let fd: number;
  try {
    // Neither flag exists on Windows. Without O_NONBLOCK, opening a pipe would wait forever.
    fd = openSync(realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return refuse(code === "EISDIR" || code === "ENXIO" || code === "EPERM" ? "not_a_file" : "missing");
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const verdict = ((): PathRefusal | null => {
      if (!opened.isFile()) return "not_a_file";
      if (opened.size > BigInt(MAX_HANDOVER_BYTES)) return "too_large";
      // The name must still lead to what was opened, so that a folder swapped for a link in between is caught.
      const named = lstatSync(realPath, { bigint: true });
      return disk.realpath(realPath) === realPath && named.ino === opened.ino && named.dev === opened.dev ? null : "outside";
    })();
    if (verdict !== null) {
      closeSync(fd);
      return refuse(verdict);
    }
    return { ok: true, fd, size: Number(opened.size), name: (process.platform === "win32" ? win32 : posix).basename(realPath), realPath };
  } catch {
    closeSync(fd);
    return refuse("missing");
  }
}

/** Compares real paths folder by folder: demo2 is not inside demo. */
export function isInside(realPath: string, realRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  const inner = segments(realPath, platform).map((part) => comparable(part, platform));
  const outer = segments(realRoot, platform).map((part) => comparable(part, platform));
  return outer.length <= inner.length && outer.every((part, index) => part === inner[index]);
}

const SECRET_NAMES = new Set([
  ".git", ".ssh", ".aws", ".azure", ".claude", ".gnupg", ".kube", ".docker",
  ".netrc", "_netrc", ".npmrc", ".pypirc", ".pgpass", ".git-credentials",
]);
const SECRET_STARTS = [".env", "id_", "credentials", "secrets", ".credentials", ".secrets"];
// client_secret_1.json, app-secrets.yaml, secret.yaml; but not secretary.md.
const SECRET_WORD = /(^|[._-])(secrets?|credentials?)([._-]|$)/;
// tokens.json, passwords.txt, service-account.json, env.prod; but not token.ts or env.d.ts, which are code about them.
const SECRET_FILE =
  /^env[._-]|(^|[._-])(tokens?|passwords?|passwd|htpasswd|api[._-]?keys?|service[._-]?accounts?([._-]?keys?)?)([._-]|$)/;
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|css|scss|sass|less|vue|svelte|html|go|py|rb|rs|java|kt|swift|cs|c|cc|cpp|h|hpp|php|dart|scala)$/;
const SECRET_ENDS = [".env", ".pem", ".key", ".pfx", ".p12", ".kdbx", ".ppk", ".jks", ".keystore"];

/** A name on every system the way the least strict disk would match it. */
function plainName(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toLowerCase()
    .replace(/[. ]+$/, "");
}

/** A folder of this name usually holds design tokens, so its files are judged one by one. A file of this name is not. */
function isTokens(name: string): boolean {
  return plainName(name) === "tokens";
}

function isFolder(realPath: string, fs: PathFs): boolean {
  try {
    fs.list(realPath);
    return true;
  } catch {
    return false;
  }
}

/** Judges one name. Say whether it is a folder; when that is not known, it is judged as a file, which is stricter. */
export function isSecretName(name: string, isDirectory = false): boolean {
  const plain = plainName(name);
  if (isDirectory && plain === "tokens") return false;
  return (
    SECRET_NAMES.has(plain) ||
    SECRET_WORD.test(plain) ||
    (SECRET_FILE.test(plain) && !CODE.test(plain)) ||
    plain.includes(".env.") ||
    SECRET_STARTS.some((start) => plain.startsWith(start)) ||
    SECRET_ENDS.some((end) => plain.endsWith(end))
  );
}

/** What can be refused before touching the disk. */
function checkSpelling(input: unknown, platform: NodeJS.Platform): PathRefusal | null {
  if (typeof input !== "string" || input === "" || input.includes("\0")) return "invalid";
  // Covers \\server, //server, \\?\ and \\.\.
  if (/^[\\/]{2}/.test(input)) return "network";
  // Claude Code trims paths and expands ~, so what it opens would not be what was checked here.
  if (input !== input.trim() || input.startsWith("~")) return "invalid";
  const parts = input.split(/[\\/]/);
  if (parts.includes("..")) return "traversal";
  if (platform !== "win32") return null;

  // A single leading slash means the current drive, or /c/ for a shell that translates it.
  if (/^[\\/]/.test(input)) return "invalid";
  const rest = /^[A-Za-z]:[\\/]/.test(input) ? input.slice(2) : input;
  if (rest.includes(":")) return "stream";
  if (/[<>"|?*\u0001-\u001f]/.test(rest)) return "invalid";
  // Windows drops trailing dots and spaces when it opens the file, and treats device names as devices anywhere.
  const doubtful = (part: string) =>
    (part !== "." && /[. ]$/.test(part)) || /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(\.|$)/i.test(part);
  return rest.split(/[\\/]/).some(doubtful) ? "invalid" : null;
}

function realRoot(root: string, path: typeof posix, fs: PathFs): string[] {
  if (!path.isAbsolute(root)) return [];
  try {
    return [fs.realpath(root)];
  } catch {
    return [];
  }
}

/** The part of an absolute path below the first folder that contains it, or all of it. */
function belowAny(folders: readonly string[], asked: string, platform: NodeJS.Platform): string[] {
  const folder = folders.find((candidate) => isInside(asked, candidate, platform));
  return segments(asked, platform).slice(folder === undefined ? 0 : segments(folder, platform).length);
}

/**
 * Through WSL, a Windows disk opens .env as ENV~1 while its real path keeps the short name.
 * A name like that counts only if its folder lists it.
 */
function hidesBehindShortName(
  realPath: string,
  levels: number,
  path: typeof posix,
  platform: NodeJS.Platform,
  fs: PathFs,
): boolean {
  for (let at = realPath, level = 0; level < levels; at = path.dirname(at), level += 1) {
    if (!/~\d/.test(path.basename(at))) continue;
    try {
      const wanted = comparable(path.basename(at), platform);
      if (!fs.list(path.dirname(at)).some((name) => comparable(name, platform) === wanted)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function segments(path: string, platform: NodeJS.Platform): string[] {
  return path.split(platform === "win32" ? /[\\/]/ : "/").filter((part) => part !== "");
}

function comparable(part: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return part.toLowerCase();
  if (platform === "darwin") return part.normalize("NFC").toLowerCase();
  return part;
}

function refuse(reason: PathRefusal): { ok: false; reason: PathRefusal } {
  return { ok: false, reason };
}
