// `npm run build` (desktop): compiles the Electron main process with esbuild.
//
//   build/main.js        the app's main process (src/main.ts), the only file
//                        packaged into app.asar besides package.json
//   build/smoke-lib.js   the pure helpers the CI smoke drivers load
//                        (desktop/smoke/*.mjs), so they fork the entry with
//                        exactly the env and flags the app uses
//
// The main process imports the repo's own `src/lib/host/lan.ts` (the invite
// redaction) through the `@/` alias, as the server does.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { build, type BuildOptions } from "esbuild";

const desktop = path.resolve(import.meta.dirname, "..");

export async function buildMain(): Promise<void> {
  const common: BuildOptions = {
    bundle: true,
    platform: "node",
    format: "cjs",
    // Electron 45 ships Node 24.
    target: "node24",
    tsconfig: path.join(desktop, "tsconfig.json"),
    external: ["electron"],
    legalComments: "none",
    logLevel: "warning",
  };
  const main = await build({ ...common, metafile: true, entryPoints: [path.join(desktop, "src", "main.ts")], outfile: path.join(desktop, "build", "main.js") });
  // The notices generator lists the npm packages inlined into main.js (D9 source 5).
  writeFileSync(path.join(desktop, "build", "main.meta.json"), JSON.stringify(main.metafile));
  await build({ ...common, entryPoints: [path.join(desktop, "src", "smoke-lib.ts")], outfile: path.join(desktop, "build", "smoke-lib.js") });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  buildMain().then(
    () => process.stdout.write("desktop main built: build/main.js, build/smoke-lib.js\n"),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
