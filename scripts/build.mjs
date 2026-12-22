// Builds the single-file scripts the plugin ships in dist/.
//
//   node scripts/build.mjs          release build into dist/, address from REACHPATH_BUILD_URL
//   node scripts/build.mjs --dev    development build into dist-dev/, never published
//
// Without REACHPATH_BUILD_URL the server still starts, but makes no request and says that it is not configured.
// A development build reads REACHPATH_DEV_URL at run time and accepts only 127.0.0.1.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entries = { server: "src/server.ts", guard: "src/guard.ts", "mock-server": "mock-server/main.ts" };

export async function build({ dev, url = "", out = join(root, dev ? "dist-dev" : "dist"), only }) {
  if (url && !(URL.canParse(url) && new URL(url).protocol === "https:" && new URL(url).origin === url)) {
    throw new Error("REACHPATH_BUILD_URL must be an https address without a path, such as https://reachpath.example");
  }
  const names = only ?? (dev ? ["server", "guard", "mock-server"] : ["server", "guard"]);
  const { metafile } = await bundle({
    absWorkingDir: root,
    entryPoints: names.map((name) => ({ in: entries[name], out: name })),
    outdir: out,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    charset: "utf8",
    // Also removes the development code from a release build.
    minifySyntax: true,
    legalComments: "none",
    metafile: true,
    define: { __REACHPATH_URL__: JSON.stringify(dev ? "" : url), __REACHPATH_DEV__: String(dev) },
    // Some bundled packages are CommonJS and load Node modules with require.
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
    },
  });
  if (!only) writeFileSync(join(out, "THIRD-PARTY-LICENSES.txt"), licenses(Object.keys(metafile.inputs)));
  if (dev && !only) copyPlugin(out);
}

/** The license texts of the packages inside the bundles, in a fixed order. */
function licenses(inputs) {
  const packages = new Set(inputs.map((file) => /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1]).filter(Boolean));
  return [...packages]
    .sort()
    .map((name) => {
      const folder = join(root, "node_modules", name);
      const { version, license } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
      const text = ["LICENSE", "LICENSE.md", "LICENSE.txt", "license", "LICENCE"]
        .map((file) => {
          try {
            return readFileSync(join(folder, file), "utf8");
          } catch {
            return null;
          }
        })
        .find(Boolean);
      if (!text) throw new Error(`No license text for ${name}`);
      return `${name} ${version} (${license})\n\n${text.replaceAll("\r\n", "\n").trim()}\n`;
    })
    .join(`\n${"-".repeat(80)}\n\n`);
}

/** A whole plugin folder with the development build, for `claude --plugin-dir dist-dev/plugin`. */
function copyPlugin(out) {
  const plugin = join(out, "plugin");
  rmSync(plugin, { recursive: true, force: true });
  mkdirSync(join(plugin, "dist"), { recursive: true });
  for (const name of [".claude-plugin", "hooks", "skills"]) cpSync(join(root, name), join(plugin, name), { recursive: true });
  for (const name of ["server", "guard"]) cpSync(join(out, `${name}.mjs`), join(plugin, "dist", `${name}.mjs`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dev = process.argv.includes("--dev");
  await build({ dev, url: process.env.REACHPATH_BUILD_URL ?? "" });
  console.log(
    dev
      ? "dist-dev/ is ready"
      : process.env.REACHPATH_BUILD_URL
        ? "dist/ is ready"
        : "dist/ is ready, without a ReachPath address: it will not connect",
  );
}
