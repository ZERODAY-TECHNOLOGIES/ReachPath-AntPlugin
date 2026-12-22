import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSafePattern, mayHoldSecrets } from "../../src/guard/search.ts";

describe("patterns", () => {
  it.each([
    "*", "**/*.ts", "docs/**", "*.{ts,tsx}", "{a,b}/{c,d{e,f}}/*", "!*.test.ts", "*.ts !*.test.ts", "*.ts,*.js", "a..b.md",
    "app/(group)/page.tsx", "[a-z]*.md", ".github/**", "./docs/*", "file name.md", "**/.env.example",
  ])("allows %s", (pattern) => expect(isSafePattern(pattern, "linux")).toBe(true));
  it.each([
    "", "..", "../x", "a/../b", "a/..", "/etc/*", "~/x", "~", "C:/x", "c:\\x", "\\\\server\\x", "//server/x", "a\0",
    "{..,x}/y", ".{.,x}/y", "{.,x}{.,y}/z", ".{,x}./y", "{.}{.}/x", "{a,{b,..}}/x", "{/etc,x}/*", "!/etc/x", "*.ts /etc/*",
    "[.][.]/x", "[.]./x", "[!a]/[/]etc", "@(..)/x", "+(.)/x", "\\.\\./x", "..\\x", "{a,b", "a}b", "{a,b}".repeat(12),
  ])("refuses %j", (pattern) => expect(isSafePattern(pattern, "linux")).toBe(false));
  it("reads backslashes as folders on Windows", () => {
    expect(isSafePattern("docs\\*.md", "win32")).toBe(true);
    expect(isSafePattern("..\\*.md", "win32")).toBe(false);
    expect(isSafePattern("\\x", "win32")).toBe(false);
    expect(isSafePattern("docs\\*.md", "linux")).toBe(false);
  });
  it.each([undefined, null, 5, ["*"]])("refuses %j", (pattern) => expect(isSafePattern(pattern, "linux")).toBe(false));
});

describe("folders with secrets", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "search "));
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    writeFileSync(join(dir, "a", "b", "x.md"), "");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  it("finds none", () => expect(mayHoldSecrets(dir)).toBe(false));
  it("finds one at any depth", () => {
    writeFileSync(join(dir, "a", "b", "tls.pem"), "");
    expect(mayHoldSecrets(dir)).toBe(true);
  });
  it("looks into a folder named tokens and judges its files, but not a file of that name", () => {
    mkdirSync(join(dir, "a", "tokens"));
    writeFileSync(join(dir, "a", "tokens", "colors.json"), "");
    expect(mayHoldSecrets(dir)).toBe(false);
    writeFileSync(join(dir, "a", "tokens", "tokens.json"), "");
    expect(mayHoldSecrets(dir)).toBe(true);
    rmSync(join(dir, "a", "tokens"), { recursive: true });
    writeFileSync(join(dir, "a", "tokens"), "");
    expect(mayHoldSecrets(dir)).toBe(true);
  });
  it("does not follow links, as the search does not", () => {
    symlinkSync(dir, join(dir, "a", "loop"), "junction");
    expect(mayHoldSecrets(dir)).toBe(false);
  });
  it("gives up on a folder too large to check", () => expect(mayHoldSecrets(dir, 2)).toBe(true));
  it("refuses what it cannot open", () => expect(mayHoldSecrets(join(dir, "none"))).toBe(true));
});
