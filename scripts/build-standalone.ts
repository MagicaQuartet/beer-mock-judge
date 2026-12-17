// `npm run build:standalone` (#60): builds the self-contained server bundle
// in `dist/server/` that the desktop app (#61) forks:
//
//   server-entry.js          the entry to run (scripts/server-entry.ts, compiled)
//   server.js, .next/, node_modules/   Next's standalone output
//   .next/static/, public/   assets, which Next leaves out of standalone
//                            (public/ only when it exists; none since #108)
//   prisma/migrations/       applied at start by the runtime migrator
//   src/generated/prisma/    the Prisma query engine for this platform
//
// Run it with `node dist/server/server-entry.js` and DATABASE_URL / PORT /
// HOSTNAME set (README "Standalone server bundle"); on Node 20.19+ in 20.x,
// 22.12–22.14 or 23.0–23.4, add `--no-experimental-require-module` after
// `node` (README "Contract for callers"; the printed Run: line does it for the
// building Node, and the repo's pinned 22.24.0 needs none). At run time
// the entry pins the query engine to the bundle's copy (the bundled client
// would otherwise look in the build machine's src/generated/prisma first) and
// confines package lookup, by `require` and `import()`, to the bundle, so a
// file missing from it is refused rather than found above it. The build fails
// (`checkBundle`) if a `.env*` file can't be removed, a database or backup
// file got in, a `*.pem` or `*.key` file got in (each install makes its own
// TLS key outside the bundle, `BJCP_TLS_DIR`, #74), or any symlink is in it
// (a symlinked node_modules in the checkout would ship as a link to the build
// machine's folder).
//
// `output: "standalone"` is switched on only here (BJCP_STANDALONE=1, see
// next.config.ts), so `npm run build` / `npm start` / `npm run dev` are
// unchanged. Both builds write .next/, so the last one run is what `npm start`
// serves; the two differ only by .next/standalone.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import { build } from "esbuild";
import { BUNDLE, checkBundle, pickQueryEngine, REQUIRE_MODULE_FLAG, requireModuleFlag } from "@/lib/standalone/server-env";

const root = process.cwd();
const outDir = path.join(root, "dist", "server");

function fail(message: string): never {
  throw new Error(message);
}

function runNextBuild(): void {
  const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");
  const result = spawnSync(process.execPath, [nextBin, "build"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, BJCP_STANDALONE: "1" },
  });
  if (result.status !== 0) fail(`next build exited with ${result.status ?? result.signal}.`);
}

function copyMigrations(): number {
  const from = path.join(root, "prisma", "migrations");
  const to = path.join(outDir, BUNDLE.migrations);
  mkdirSync(to, { recursive: true });
  let count = 0;
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const sql = path.join(from, entry.name, "migration.sql");
      if (!existsSync(sql)) fail(`${sql} is missing.`);
      mkdirSync(path.join(to, entry.name));
      cpSync(sql, path.join(to, entry.name, "migration.sql"));
      count++;
    } else if (entry.name === "migration_lock.toml") {
      cpSync(path.join(from, entry.name), path.join(to, entry.name));
    }
  }
  return count;
}

/** Makes sure the bundle holds this platform's engine (Next's trace normally copied it already). */
function ensureEngine(): string {
  const source = path.join(root, "src", "generated", "prisma");
  const target = path.join(outDir, BUNDLE.engineDir);
  mkdirSync(target, { recursive: true });
  for (const file of readdirSync(source).filter((name) => /query_engine.*\.node$/.test(name))) {
    if (!existsSync(path.join(target, file))) cpSync(path.join(source, file), path.join(target, file));
  }
  return (
    pickQueryEngine(readdirSync(target), process.platform, process.arch) ??
    fail(`No Prisma query engine for ${process.platform}-${process.arch} in ${target}; run \`npx prisma generate\`.`)
  );
}

async function compileEntry(): Promise<void> {
  await build({
    entryPoints: [path.join(root, "scripts", "server-entry.ts")],
    outfile: path.join(outDir, BUNDLE.entry),
    bundle: true,
    platform: "node",
    format: "cjs",
    // Electron 33+ ships Node 20 or later; nothing here needs newer syntax.
    target: "node20",
    tsconfig: path.join(root, "tsconfig.json"),
    // The generated Prisma client reads import.meta.url, which CJS lacks.
    banner: { js: 'const __entryImportMetaUrl = require("node:url").pathToFileURL(__filename).href;' },
    define: { "import.meta.url": "__entryImportMetaUrl", "process.env.NODE_ENV": '"production"' },
    legalComments: "none",
    logLevel: "warning",
  });
}

async function main(): Promise<void> {
  if (!existsSync(path.join(root, "src", "generated", "prisma"))) {
    fail("The Prisma client is missing; run `npm install` (or `npx prisma generate`) first.");
  }
  runNextBuild();
  const standalone = path.join(root, ".next", "standalone");
  if (!existsSync(path.join(standalone, BUNDLE.nextServer))) {
    fail(`${standalone}/${BUNDLE.nextServer} is missing; did next.config.ts switch on output: "standalone"?`);
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(standalone, outDir, { recursive: true, verbatimSymlinks: true });
  cpSync(path.join(root, ".next", "static"), path.join(outDir, ".next", "static"), { recursive: true });
  if (existsSync(path.join(root, "public"))) {
    cpSync(path.join(root, "public"), path.join(outDir, "public"), { recursive: true });
  }
  const migrations = copyMigrations();
  const engine = ensureEngine();
  await compileEntry();
  // Next copies the repo's .env and .env.production into standalone output, and
  // its server would load them at start: deleted, since the entry takes its
  // settings only from the environment it is given (and refuses to start beside
  // one). Then fails on members' data, a PEM or key file (a TLS key here would
  // ship to every downloader; each install makes its own) or any symlink.
  checkBundle(outDir);

  const entry = path.join(outDir, BUNDLE.entry);
  const sizeMb = (statSync(entry).size / 1024 / 1024).toFixed(1);
  // The flag the bundle needs on the Node that built it, the one a local run uses.
  const flag = requireModuleFlag(process.features, Module as { registerHooks?: unknown });
  process.stdout.write(
    [
      "",
      `Standalone server bundle: ${path.relative(root, outDir)}/`,
      `  entry      ${BUNDLE.entry} (${sizeMb} MB)`,
      `  migrations ${migrations}`,
      `  engine     ${path.join(BUNDLE.engineDir, engine)}`,
      "",
      `Run: DATABASE_URL="file:/absolute/path/app.db" PORT=3000 HOSTNAME=127.0.0.1 node ${flag ? `${flag} ` : ""}${path.relative(root, entry)}`,
      flag
        ? `     (${flag}: needed on this Node, ${process.version}; README "Contract for callers" says on which)`
        : `     (on Node 20.19+ in 20.x, 22.12–22.14 or 23.0–23.4, add ${REQUIRE_MODULE_FLAG}: README "Contract for callers")`,
      ...(typeof (Module as { registerHooks?: unknown }).registerHooks === "function"
        ? [
            `     (this Node, ${process.version}, has module.registerHooks: \`${/\s/.test(process.execPath) ? JSON.stringify(process.execPath) : process.execPath} scripts/caller-check.mjs\` must pass before the entry runs on it; README "Contract for callers")`,
          ]
        : []),
      "",
    ].join("\n"),
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
