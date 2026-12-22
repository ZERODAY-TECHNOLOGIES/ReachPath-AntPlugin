import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_HANDOVER_BYTES, checkHandover } from "../../src/paths.ts";

let project: string;
const sized = (name: string, bytes: number) => {
  const fd = openSync(join(project, name), "w");
  ftruncateSync(fd, bytes);
  closeSync(fd);
};
beforeAll(() => {
  project = realpathSync.native(mkdtempSync(join(tmpdir(), "handover ")));
  mkdirSync(join(project, "out"));
  mkdirSync(join(project, "docs"));
  writeFileSync(join(project, "out", "report.txt"), "first");
  writeFileSync(join(project, "docs", "a.txt"), "a");
  writeFileSync(join(project, ".env"), "A=1");
  sized("limit.bin", MAX_HANDOVER_BYTES);
  sized("over.bin", MAX_HANDOVER_BYTES + 1);
  sized("empty.txt", 0);
  symlinkSync(tmpdir(), join(project, "away"), "junction");
});
afterAll(() => rmSync(project, { recursive: true, force: true }));

const refused = (input: unknown, reason: string, roots?: string[]) =>
  expect(checkHandover(input, { projectRoot: project, ...(roots ? { roots } : {}) })).toEqual({ ok: false, reason });

describe("files handed over", () => {
  it("opens the file once and keeps that descriptor when the name changes hands", () => {
    const result = checkHandover("out/report.txt", { projectRoot: project });
    if (!result.ok) throw new Error(result.reason);
    try {
      expect(result).toMatchObject({ size: 5, name: "report.txt", realPath: join(project, "out", "report.txt") });
      if (process.platform !== "win32") {
        writeFileSync(join(project, "out", "other.txt"), "SWAPPED");
        renameSync(join(project, "out", "other.txt"), join(project, "out", "report.txt"));
      }
      const buffer = Buffer.alloc(16);
      expect(buffer.toString("utf8", 0, readSync(result.fd, buffer, 0, 16, 0))).toBe("first");
    } finally {
      closeSync(result.fd);
    }
  });
  it("takes exactly 20 MB and nothing more", () => {
    const result = checkHandover("limit.bin", { projectRoot: project });
    expect(result.ok).toBe(true);
    if (result.ok) closeSync(result.fd);
    refused("over.bin", "too_large");
  });
  it("takes an empty file", () => {
    const result = checkHandover("empty.txt", { projectRoot: project });
    expect(result).toMatchObject({ ok: true, size: 0 });
    if (result.ok) closeSync(result.fd);
  });
  it("refuses folders, secrets, ways out and absolute paths", () => {
    refused("out", "not_a_file");
    refused(".", "not_a_file");
    refused(".env", "secret");
    refused("../x", "traversal");
    refused("away", "outside");
    refused("none", "missing");
    refused(join(project, "out", "report.txt"), "invalid");
    refused(undefined, "invalid");
  });
  it("can be narrowed to the folders a question may read", () => {
    refused("out/report.txt", "outside", [join(project, "docs")]);
    refused("docs/a.txt", "outside", []);
    const result = checkHandover("docs/a.txt", { projectRoot: project, roots: [join(project, "docs")] });
    expect(result.ok).toBe(true);
    if (result.ok) closeSync(result.fd);
  });
  it("never widens beyond the project", () => {
    refused("away", "outside", [realpathSync.native(tmpdir())]);
  });
  it.skipIf(process.platform === "win32")("does not hang on a pipe", () => {
    execFileSync("mkfifo", [join(project, "pipe")]);
    refused("pipe", "not_a_file");
  });
});
