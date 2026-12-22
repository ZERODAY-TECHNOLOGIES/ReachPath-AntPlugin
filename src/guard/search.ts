// Extra checks for Glob and Grep, which take patterns and walk folders on their own.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isSecretName } from "../paths.ts";

const MAX_ALTERNATIVES = 512;
const MAX_ENTRIES = 10_000;

/** True when a glob cannot leave the folder it is applied to, however its braces and brackets are read. */
export function isSafePattern(pattern: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (typeof pattern !== "string" || pattern.trim() === "" || pattern.includes("\0")) return false;
  // On Windows a backslash separates folders. Elsewhere it hides the next character, which no honest search needs.
  if (platform !== "win32" && pattern.includes("\\")) return false;
  const plain = pattern.replaceAll("\\", "/");
  if (/[?*+@!]\(/.test(plain)) return false;
  if (/\[[^\]]*[./][^\]]*\]/.test(plain)) return false;
  const alternatives = expandBraces(plain);
  if (alternatives === null) return false;
  return alternatives.every((whole) =>
    // Grep splits its glob at spaces and commas, so each piece is judged as a pattern of its own.
    [whole, ...whole.split(/[\s,]+/)].every((piece) => {
      const bare = piece.trim().replace(/^!+/, "");
      return !/^([/~]|[A-Za-z]:)/.test(bare) && !bare.split("/").includes("..");
    }),
  );
}

/** All spellings of a pattern with braces, or null when they do not close or are too many. */
function expandBraces(pattern: string): string[] | null {
  const done: string[] = [];
  const open = [pattern];
  while (open.length > 0) {
    const current = open.pop() as string;
    // The innermost group: no brace between its ends.
    const group = /\{([^{}]*)\}/.exec(current);
    if (group === null) {
      if (/[{}]/.test(current)) return null;
      done.push(current);
    } else {
      const before = current.slice(0, group.index);
      const after = current.slice(group.index + group[0].length);
      for (const choice of (group[1] ?? "").split(",")) open.push(before + choice + after);
    }
    if (done.length + open.length > MAX_ALTERNATIVES) return null;
  }
  return done;
}

/**
 * True when a search below `directory` could look inside a secret file, or when that cannot be established quickly.
 * The names of matching files are enough to guess a secret letter by letter, so such a search is refused.
 */
export function mayHoldSecrets(directory: string, maxEntries: number = MAX_ENTRIES): boolean {
  const waiting = [directory];
  let seen = 0;
  try {
    for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
      for (const entry of readdirSync(next, { withFileTypes: true })) {
        seen += 1;
        if (seen > maxEntries || isSecretName(entry.name, entry.isDirectory())) return true;
        // Links are not followed, neither here nor by the search itself.
        if (entry.isDirectory()) waiting.push(join(next, entry.name));
      }
    }
  } catch {
    return true;
  }
  return false;
}
