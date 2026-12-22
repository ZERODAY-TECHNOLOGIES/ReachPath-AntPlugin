import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkHandover, checkPath, isSecretName } from "../../src/paths.ts";

// Real files on whatever system runs the tests.
let base: string;
let project: string;
beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "paths ăî ")));
  project = join(base, "demo");
  for (const dir of ["demo/docs/deep", "demo/src", "demo/.git", "demo2/docs", "outside", "demo/docs/.ssh"]) {
    mkdirSync(join(base, dir), { recursive: true });
  }
  for (const file of [
    "demo/docs/a.md",
    "demo/docs/deep/ghid în română.md",
    "demo/docs/.env",
    "demo/docs/.ssh/config",
    "demo/docs/server.pem",
    "demo/docs/a~1.md",
    "demo/src/main.ts",
    "demo/.git/config",
    "demo2/docs/a.md",
    "outside/x.txt",
  ]) {
    writeFileSync(join(base, file), "x");
  }
  // A junction on Windows needs no extra rights; elsewhere the type is ignored.
  symlinkSync(join(base, "outside"), join(project, "docs", "out"), "junction");
  symlinkSync(join(base, "demo2"), join(project, "docs", "two"), "junction");
  symlinkSync(join(project, "docs", "deep"), join(project, "docs", "in"), "junction");
  if (process.platform !== "win32") {
    symlinkSync(join(project, "docs", ".env"), join(project, "docs", "plain.txt"));
    symlinkSync(join(project, "docs", "a.md"), join(project, "docs", "good.txt"));
    symlinkSync(join(project, "docs", "loop"), join(project, "docs", "loop"));
    symlinkSync(join(base, "nowhere"), join(project, "docs", "dangling"));
  }
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const check = (input: unknown, roots = [join(project, "docs")]) => checkPath(input, { cwd: project, roots });
const refused = (reason: string) => ({ ok: false, reason });

describe("allowed", () => {
  it("a file, absolute or relative to the window's folder", () => {
    const realPath = join(project, "docs", "a.md");
    expect(check(realPath)).toEqual({ ok: true, realPath });
    expect(check("docs/a.md")).toEqual({ ok: true, realPath });
    expect(check("./docs/a.md")).toEqual({ ok: true, realPath });
  });
  it("spaces and diacritics", () => expect(check("docs/deep/ghid în română.md").ok).toBe(true));
  it("the root itself", () => expect(check("docs")).toEqual({ ok: true, realPath: join(project, "docs") }));
  it("a link that stays inside, reported by its real path", () => {
    expect(check("docs/in/ghid în română.md")).toEqual({
      ok: true,
      realPath: join(project, "docs", "deep", "ghid în română.md"),
    });
  });
  it("the whole project when the root is the project", () => {
    expect(check("src/main.ts", [project]).ok).toBe(true);
    expect(check("src/main.ts", [project + sep]).ok).toBe(true);
  });
  it("a file whose name only looks like a short name", () => expect(check("docs/a~1.md").ok).toBe(true));
  it.skipIf(process.platform === "win32")("a file link that stays inside", () => {
    expect(check("docs/good.txt").ok).toBe(true);
  });
});

describe("refused", () => {
  it.each([
    [undefined, "invalid"],
    [null, "invalid"],
    [7, "invalid"],
    [["docs/a.md"], "invalid"],
    ["", "invalid"],
    ["docs/a.md\0.txt", "invalid"],
    [" docs/a.md", "invalid"],
    ["docs/a.md ", "invalid"],
    ["docs/a.md\n", "invalid"],
    ["~", "invalid"],
    ["~/x", "invalid"],
    ["~root/x", "invalid"],
    ["//server/share/x", "network"],
    ["\\\\server\\share\\x", "network"],
    ["\\/server/x", "network"],
    ["\\\\?\\C:\\x", "network"],
    ["\\\\.\\pipe\\x", "network"],
    ["docs/../docs/a.md", "traversal"],
    ["../demo2/docs/a.md", "traversal"],
    ["docs\\..\\a.md", "traversal"],
    ["docs/none.md", "missing"],
    ["src/main.ts", "outside"],
    ["docs/out/x.txt", "outside"],
    ["docs/two/docs/a.md", "outside"],
    ["docs/.env", "secret"],
    ["docs/server.pem", "secret"],
    ["docs/.ssh/config", "secret"],
  ])("%j as %s", (input, reason) => expect(check(input)).toEqual(refused(reason)));

  it("a sibling that shares the prefix", () => {
    expect(checkPath(join(base, "demo2", "docs", "a.md"), { cwd: project, roots: [project] })).toEqual(refused("outside"));
  });
  it("everything without roots, or when no root exists", () => {
    expect(check("docs/a.md", [])).toEqual(refused("outside"));
    expect(check("docs/a.md", [join(project, "gone")])).toEqual(refused("outside"));
    expect(check("docs/a.md", [""])).toEqual(refused("outside"));
  });
  it("the git folder when the whole project is shared", () => {
    expect(check(".git/config", [project])).toEqual(refused("secret"));
    expect(check(".git", [project])).toEqual(refused("secret"));
  });
  it("a relative working folder", () => {
    expect(checkPath("a.md", { cwd: "docs", roots: [project] })).toEqual(refused("invalid"));
  });
  it.skipIf(process.platform === "win32")("links to a secret, in a loop or to nothing", () => {
    expect(check("docs/plain.txt")).toEqual(refused("secret"));
    expect(check("docs/loop")).toEqual(refused("missing"));
    expect(check("docs/dangling")).toEqual(refused("missing"));
  });
});

describe("folders above the project", () => {
  let outer: string;
  beforeAll(() => {
    outer = join(base, "secrets-app", ".claude", "worktrees", "x");
    mkdirSync(join(outer, "docs"), { recursive: true });
    mkdirSync(join(outer, ".claude", "docs"), { recursive: true });
    for (const file of ["docs/a.md", "docs/.env", ".claude/docs/a.md"]) writeFileSync(join(outer, file), "x");
  });
  it("may be named like secrets", () => {
    expect(checkPath("docs/a.md", { cwd: outer, roots: [outer] }).ok).toBe(true);
    expect(checkPath(join(outer, "docs", "a.md"), { cwd: base, roots: [join(outer, "docs")] }).ok).toBe(true);
    expect(checkHandover("docs/a.md", { projectRoot: outer })).toMatchObject({ ok: true });
  });
  it("do not excuse what lies below", () => {
    expect(checkPath("docs/.env", { cwd: outer, roots: [outer] })).toEqual(refused("secret"));
    expect(checkPath(join(outer, "docs", ".env"), { cwd: outer, roots: [join(outer, "docs")] })).toEqual(refused("secret"));
    expect(checkPath("a.md", { cwd: join(outer, ".claude", "docs"), roots: [outer] })).toEqual(refused("secret"));
  });
  it("do not let a shared folder lie inside a secret one", () => {
    expect(checkPath(".claude/docs", { cwd: outer, roots: [outer] })).toEqual(refused("secret"));
    const roots = [outer, join(outer, ".claude", "docs")];
    expect(checkPath(".claude/docs/a.md", { cwd: outer, roots })).toEqual(refused("secret"));
  });
});

describe("a folder named tokens", () => {
  const roots = () => [base];
  const check = (path: string, from = roots()) => checkPath(path, { cwd: base, roots: from });
  beforeAll(() => {
    for (const dir of ["ui/tokens/deep", "ui/secrets", "ui/credentials", "ui/api-tokens", "ui/.aws", "ui/plain"]) mkdirSync(join(base, dir), { recursive: true });
    for (const file of ["ui/tokens/colors.json", "ui/tokens/tokens.json", "ui/tokens/.env", "ui/tokens/deep/a.md", "ui/secrets/a.md", "ui/credentials/a.md", "ui/api-tokens/a.md", "ui/.aws/a.md", "ui/plain/tokens"])
      writeFileSync(join(base, file), "x");
  });
  it.each(["ui/tokens", "ui/tokens/", "ui/tokens/colors.json", "ui/tokens/deep/a.md"])("%s may be read", (path) => {
    expect(check(path).ok).toBe(true);
    expect(check(join(base, path)).ok).toBe(true);
  });
  it("can be shared itself", () => {
    expect(check("ui/tokens/colors.json", [join(base, "ui/tokens")]).ok).toBe(true);
  });
  it.each(["ui/tokens/tokens.json", "ui/tokens/.env", "ui/plain/tokens", "ui/secrets/a.md", "ui/credentials/a.md", "ui/api-tokens/a.md", "ui/.aws/a.md"])(
    "%s stays secret",
    (path) => expect(check(path)).toEqual({ ok: false, reason: "secret" }),
  );
  it("is told by the caller who only has a name", () => {
    expect(isSecretName("Tokens", true)).toBe(false);
    expect(isSecretName("tokens")).toBe(true);
    for (const name of ["secrets", "credentials", ".aws", ".ssh", "api-tokens", "passwords"]) expect(isSecretName(name, true), name).toBe(true);
  });
});

describe("secret names", () => {
  it.each([
    "prod.env", "PROD.ENV", "prod.env.local", "secret.yaml", "secret", "secret-key.txt", "client_secret_1.json", "app-secrets.yaml",
    "env.prod", "env.production.local", "env-staging", "tokens.json", "token.txt", "access_token", "api-tokens.yaml", "passwords.txt",
    "password.md", "db-password", "passwd", ".htpasswd", "htpasswd.bak", "service-account.json", "service_account_prod.json",
    "serviceAccountKey.json", "api_keys.json", "apikey.txt", "credential.json", "aws-credentials", "db.secret", ".env.example",
    ".env", ".env.local", ".ENV", ".envrc", ".env.", ".env ", ".Env.Production", "a.pem", "A.PEM", "tls.key", "x.pfx",
    "x.p12", "x.kdbx", "id_rsa", "id_rsa.pub", "id_ed25519", "ID_ED25519_work", "id_ecdsa", "credentials",
    "credentials.json", "Credentials.xml", "secrets", "secrets.yaml", ".git", ".GIT", ".ssh", ".aws", ".azure", ".claude",
    ".npmrc", ".netrc", "_netrc", ".pypirc", ".pgpass", ".git-credentials", "x.ppk", "x.jks", "x.keystore", ".gnupg",
    ".kube", ".docker", ".credentials.json", ".g\u200cit", ".\u017fsh", "a.pem. .",
  ])("%j", (name) => expect(isSecretName(name)).toBe(true));
  it.each(["a.md", "env", "environment.ts", ".gitignore", ".github", "keys.ts", "monkey", "a.keys", "my-id_rsa.txt", "grid_x", ".", "", "secretary.md", "accredentials.md", "env.ts", "vite-env.d.ts", "nosecret.md", "tokenizer.json", "token.ts", "design-tokens.css", "password-reset.tsx", "env.d.ts", "env.mjs", "service-account.go", "environment.json"])(
    "not %j",
    (name) => expect(isSecretName(name)).toBe(false),
  );
});
