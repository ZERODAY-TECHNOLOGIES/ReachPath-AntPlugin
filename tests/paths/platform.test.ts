import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { checkPath, isInside, type PathFs } from "../../src/paths.ts";

// A small NTFS: case is ignored, trailing dots and spaces are dropped, short names and junctions resolve.
const entries = [
  "C:\\Work\\Demo\\docs\\a.md",
  "C:\\Work\\Demo\\docs\\.env",
  "C:\\Work\\Demo\\docs\\sub folder\\ghid în română.md",
  "C:\\Work\\Demo\\docs\\ENV~1.txt",
  "C:\\Work\\Demo2\\docs\\a.md",
  "C:\\c\\Work\\x.md",
  "D:\\Other\\x.md",
];
const aliases: Record<string, string> = {
  "c:\\work\\demo\\docs\\env~1": "C:\\Work\\Demo\\docs\\.env",
  "c:\\work\\demo\\docs\\junction": "D:\\Other",
  "c:\\work\\demo\\docs\\share": "\\\\server\\share",
};
const windows: PathFs = {
  realpath(path) {
    const plain = path
      .split("\\")
      .map((part) => part.replace(/[. ]+$/, ""))
      .join("\\")
      .replace(/\\$/, "");
    const key = plain.toLowerCase();
    for (const [from, to] of Object.entries(aliases)) {
      if (key === from || key.startsWith(`${from}\\`)) return to + plain.slice(from.length);
    }
    const hit = entries.find((entry) => entry.toLowerCase() === key || entry.toLowerCase().startsWith(`${key}\\`));
    if (hit === undefined) throw Object.assign(new Error("none"), { code: "ENOENT" });
    return hit.slice(0, plain.length);
  },
  list: (dir) =>
    entries.filter((entry) => win32.dirname(entry).toLowerCase() === dir.toLowerCase()).map((entry) => win32.basename(entry)),
};
const onWindows = (input: string, roots = ["C:\\Work\\Demo\\docs"]) =>
  checkPath(input, { cwd: "C:\\Work\\Demo", roots, platform: "win32", fs: windows });

describe("Windows", () => {
  it.each([
    "docs\\a.md",
    "docs/a.md",
    "C:\\Work\\Demo\\docs\\a.md",
    "c:/work/demo/DOCS/A.MD",
    "docs\\sub folder\\ghid în română.md",
    "docs\\ENV~1.txt",
  ])("allows %s", (input) => expect(onWindows(input).ok).toBe(true));
  it("compares roots without case", () => expect(onWindows("docs\\a.md", ["c:\\WORK\\demo\\DOCS\\"]).ok).toBe(true));
  it("reports the name on disk", () => {
    expect(onWindows("DOCS\\A.MD")).toEqual({ ok: true, realPath: "C:\\Work\\Demo\\docs\\a.md" });
  });
  it.each([
    ["C:\\Work\\Demo2\\docs\\a.md", "outside"],
    ["docs\\.ENV", "secret"],
    ["docs\\ENV~1", "secret"],
    ["docs\\junction\\x.md", "outside"],
    ["docs\\share\\x.md", "network"],
    ["docs\\.env.", "invalid"],
    ["docs\\.env ", "invalid"],
    ["docs.\\a.md", "invalid"],
    ["docs \\a.md", "invalid"],
    ["docs\\. \\a.md", "invalid"],
    ["docs\\.. \\x", "invalid"],
    ["docs\\a.md:stream", "stream"],
    ["docs\\.env::$DATA", "stream"],
    ["docs\\a.md::$DATA", "stream"],
    ["C:docs\\a.md", "stream"],
    ["C:", "stream"],
    ["\\Work\\Demo\\docs\\a.md", "invalid"],
    ["/c/Work/x.md", "invalid"],
    ["\\??\\C:\\Work\\Demo\\docs\\a.md", "invalid"],
    ["\\\\?\\C:\\Work\\Demo\\docs\\a.md", "network"],
    ["//?/C:/Work/Demo/docs/a.md", "network"],
    ["\\\\localhost\\c$\\Work\\Demo\\docs\\a.md", "network"],
    ["docs\\*.md", "invalid"],
    ["docs\\CON", "invalid"],
    ["docs\\nul.txt", "invalid"],
    ["COM1", "invalid"],
  ])("refuses %s as %s", (input, reason) => expect(onWindows(input)).toEqual({ ok: false, reason }));
});

describe("macOS and Linux case rules", () => {
  const disk = (real: string): PathFs => ({ realpath: () => real, list: () => [] });
  it("macOS ignores case and composed letters", () => {
    expect(isInside("/Work/Demo/DOCS/a", "/work/demo/docs", "darwin")).toBe(true);
    expect(isInside("/w/\u0061\u0306/x", "/w/\u0103", "darwin")).toBe(true);
    expect(isInside("/work/demo2/a", "/work/demo", "darwin")).toBe(false);
  });
  it("Linux does not", () => expect(isInside("/work/DOCS/a", "/work/docs", "linux")).toBe(false));
  it("the root of the disk contains everything", () => {
    expect(isInside("/a/b", "/", "linux")).toBe(true);
    expect(isInside("C:\\a", "C:\\", "win32")).toBe(true);
    expect(isInside("D:\\a", "C:\\", "win32")).toBe(false);
  });
  it("refuses a short name that the folder does not list, as a Windows disk mounted in WSL allows", () => {
    expect(checkPath("ENV~1", { cwd: "/mnt/c/demo", roots: ["/mnt/c/demo"], platform: "linux", fs: {
      realpath: (path) => path,
      list: () => [".env"],
    } })).toEqual({ ok: false, reason: "secret" });
  });
  it("checks the name that was asked for as well as the real one", () => {
    expect(checkPath("/p/.env", { cwd: "/p", roots: ["/p"], platform: "linux", fs: disk("/p") }).ok).toBe(false);
  });
});

describe("properties", () => {
  // A fixed seed, so a failure can be repeated.
  let seed = 20260102;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  const pick = <T,>(list: readonly T[]): T => list[random(list.length)] as T;
  const parts = ["docs", "Docs", "demo", "demo2", "..", ".", "...", ".env", ".ENV.x", "a.md", "a.pem", "x:y", "C:", "", " ", "~", "nul",
    "a\0b", "id_rsa", ".git", "é", "\\", "//", "?", "ENV~1", "docs.", "docs "];

  it.each(["win32", "darwin", "linux"] as const)("whatever is allowed on %s lies in the root and names no secret", (platform) => {
    const path = platform === "win32" ? win32 : posix;
    const cwd = platform === "win32" ? "C:\\w\\demo" : "/w/demo";
    // The most permissive disk there is: everything exists under the name it was asked for.
    const fs: PathFs = { realpath: (p) => path.normalize(p), list: () => ["ENV~1"] };
    let allowed = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const body = Array.from({ length: 1 + random(5) }, () => pick(parts)).join(pick(["/", "\\", path.sep]));
      const input = pick(["", "", `${cwd}${path.sep}`, `${path.dirname(cwd)}${path.sep}`, "/", "\\\\"]) + body;
      const result = checkPath(input, { cwd, roots: [cwd], platform, fs });
      if (!result.ok) continue;
      allowed += 1;
      const relative = path.relative(cwd, result.realPath);
      expect(relative.split(path.sep)[0], input).not.toBe("..");
      expect(path.isAbsolute(relative), input).toBe(false);
      expect(/(^|[\\/])(\.env|\.git($|[\\/])|id_rsa)|\.pem($|[\\/])|\0/i.test(result.realPath), input).toBe(false);
      if (platform === "win32") expect(/:/.test(result.realPath.slice(2)), input).toBe(false);
    }
    expect(allowed).toBeGreaterThan(100);
  });
});
