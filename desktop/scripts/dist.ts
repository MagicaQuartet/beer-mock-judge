// `npm run desktop:dist -- --arch <arm64|x64>`: builds the installer for this
// computer's OS (design brief #61 §4):
//   macOS    release/BeerMockJudge-mac-<arch>.dmg   (arm64 and x64, each on its own runner)
//   Windows  release/BeerMockJudge-win-x64.exe      (per-user NSIS)
//
// Steps: the standalone server (`npm run build:standalone` at the root,
// unless --prebuilt-server), the main process, the notices, then
// electron-builder. Its afterPack hook copies dist/server to Resources/server
// and checks the copy, the query engine's arch and the licence files, before
// electron-builder flips the fuses and signs.
//
// The arch must be this computer's: the bundle's Prisma engine and its
// runtime checks are built for the machine that ran build:standalone.
//
// Signing is optional and env-driven: with neither CSC_LINK nor CSC_NAME set,
// macOS builds are ad-hoc signed (`identity: "-"`, no hardened runtime) and
// Windows builds are unsigned. The release workflow (#62) owns real signing.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { Arch, build, type Configuration, Platform } from "electron-builder";
import { pickQueryEngine } from "@/lib/standalone/server-env";
import { buildMain } from "./build-main";
import { binaryArch, compareTrees, licenceFiles, macHelperNameMismatches, plistString, treeDigest } from "./pack-check";
import { writeNotices } from "./third-party-notices";

const desktop = path.resolve(import.meta.dirname, "..");
const root = path.dirname(desktop);
const serverBundle = path.join(root, "dist", "server");

export type DistTarget = { platform: "darwin" | "win32"; arch: "arm64" | "x64" };

/** Reads `--arch` and refuses a target this computer can't build. */
export function distTarget(argv: readonly string[], platform: NodeJS.Platform, hostArch: string): DistTarget {
  const i = argv.indexOf("--arch");
  const arch = i === -1 ? hostArch : argv[i + 1];
  if (platform !== "darwin" && platform !== "win32") throw new Error(`No installer for ${platform}: build on macOS or Windows.`);
  if (arch !== "arm64" && arch !== "x64") throw new Error(`--arch must be arm64 or x64, not ${arch ?? "(missing)"}.`);
  if (platform === "win32" && arch !== "x64") throw new Error("Windows builds are x64 only.");
  if (arch !== hostArch) throw new Error(`--arch ${arch} on a ${hostArch} computer: build each arch on its own machine (the server's Prisma engine is the build machine's).`);
  return { platform, arch };
}

/** The name the window, menus, shortcuts and installers show. */
export const PRODUCT_NAME = "맥주 모의 심사";

/**
 * The bundle ID: the product's name, never BJCP's (`domain/bjcp-licensing.md`:
 * the repo name is internal only). It keys macOS preferences and the Windows
 * uninstall entry, so it is fixed from the first release.
 *
 * On macOS Chromium puts the single-instance socket in
 * `$TMPDIR/.<bundle ID>.XXXXXX/SingletonSocket` and aborts when that path is
 * longer than 253 bytes: on macOS it binds with an oversized sockaddr
 * (SOCK_MAXADDRLEN), not the SDK's 104-byte `sun_path`
 * (`process_singleton_posix.cc`, Chromium 156). With the per-user TMPDIR
 * (`/var/folders/xx/<30>/T/`, 49 characters) this ID gives 110. Read from
 * Chromium's source.
 */
export const APP_ID = "io.github.magicaquartet.beermockjudge";
const MAC_TMPDIR_LENGTH = "/var/folders/xx/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx/T/".length;

/** The single-instance socket path Chromium uses on macOS, for the length check. */
export function macSingletonSocketPath(appId: string): string {
  return `${"/".padEnd(MAC_TMPDIR_LENGTH, "x")}.${appId}.XXXXXX/SingletonSocket`;
}

/** Whether signing credentials are in the environment (CI secrets in #62; none here). */
export function signingConfigured(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CSC_LINK || env.CSC_NAME);
}

/** The electron-builder configuration, minus the afterPack hook. */
export function builderConfig(target: DistTarget, signed: boolean): Configuration {
  return {
    appId: APP_ID,
    productName: PRODUCT_NAME,
    // ASCII names for the .app bundle and the .exe; the window and menus say 맥주 모의 심사.
    executableName: "BeerMockJudge",
    copyright: "Copyright © 2026 MagicaQuartet",
    directories: { output: "release", buildResources: "resources" },
    files: ["build/main.js", "package.json"],
    extraResources: [{ from: "build/THIRD_PARTY_NOTICES.txt", to: "THIRD_PARTY_NOTICES.txt" }],
    asar: true,
    npmRebuild: false,
    nodeGypRebuild: false,
    buildDependenciesFromSource: false,
    publish: null,
    electronLanguages: ["ko", "en"],
    // §3: the server runs as this binary in RUN_AS_NODE mode, so that fuse stays on.
    electronFuses: {
      runAsNode: true,
      enableCookieEncryption: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      loadBrowserProcessSpecificV8Snapshot: false,
      grantFileProtocolExtraPrivileges: false,
      resetAdHocDarwinSignature: target.platform === "darwin" && target.arch === "arm64",
    },
    mac: {
      target: [{ target: "dmg", arch: [target.arch] }],
      category: "public.app-category.lifestyle",
      icon: "resources/icon.png",
      artifactName: "BeerMockJudge-mac-${arch}.${ext}",
      // Unsigned builds are ad-hoc signed: Apple silicon runs no unsigned code.
      identity: signed ? undefined : "-",
      hardenedRuntime: signed,
      entitlements: signed ? "resources/entitlements.mac.plist" : undefined,
      entitlementsInherit: signed ? "resources/entitlements.mac.plist" : undefined,
      notarize: false,
      // Electron 44 dropped macOS 12 (Chromium no longer supports it).
      minimumSystemVersion: "13.0",
      // Electron finds the helper apps by CFBundleName, and electron-builder
      // names them in NFD (`sanitizedProductName`) but writes CFBundleName as
      // given (NFC): spelled differently, the app traps at launch. NFD here
      // makes them the same bytes; it is also the form HFS+ (the dmg) keeps.
      extendInfo: { CFBundleName: PRODUCT_NAME.normalize("NFD") },
    },
    dmg: { artifactName: "BeerMockJudge-mac-${arch}.${ext}", writeUpdateInfo: false },
    win: {
      target: [{ target: "nsis", arch: ["x64"] }],
      icon: "resources/icon.png",
      artifactName: "BeerMockJudge-win-${arch}.${ext}",
    },
    nsis: {
      oneClick: true,
      perMachine: false,
      allowElevation: false,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: "맥주 모의 심사",
      runAfterFinish: true,
      // The data folder (%LOCALAPPDATA%\BeerMockJudge) stays: /privacy §3.
      deleteAppDataOnUninstall: false,
      differentialPackage: false,
      artifactName: "BeerMockJudge-win-${arch}.${ext}",
    },
  };
}

type PackContext = { appOutDir: string; electronPlatformName: string; arch: Arch; packager: { getResourcesDir(appOutDir: string): string } };

/** Copies the server in and checks the package, before the fuses and signing change any bytes. */
export function afterPack(context: PackContext, target: DistTarget, bundle = serverBundle): void {
  const resources = context.packager.getResourcesDir(context.appOutDir);
  const server = path.join(resources, "server");
  rmSync(server, { recursive: true, force: true });
  // `filter` makes Node walk the folder in JS: Node 22.24.0's native folder copy writes a
  // non-ASCII destination (a checkout under a Hangul folder) to a mis-encoded sibling on Windows
  // (gotchas/tooling/windows-and-binaries.md). compareTrees below would refuse that copy either
  // way.
  cpSync(bundle, server, { recursive: true, verbatimSymlinks: true, filter: () => true });
  const problems = compareTrees(treeDigest(bundle), treeDigest(server));
  if (problems.length) throw new Error(`Resources/server differs from dist/server:\n  ${problems.slice(0, 20).join("\n  ")}`);

  const engineDir = path.join(server, "src", "generated", "prisma");
  const engine = pickQueryEngine(readdirSync(engineDir), target.platform, target.arch);
  if (!engine) throw new Error(`No ${target.platform}-${target.arch} Prisma query engine in Resources/server.`);
  const engineArch = binaryArch(readFileSync(path.join(engineDir, engine)));
  if (engineArch !== target.arch) throw new Error(`${engine} is built for ${engineArch ?? "an unknown CPU"}, not ${target.arch}.`);
  const packedArch = context.arch === Arch.arm64 ? "arm64" : context.arch === Arch.x64 ? "x64" : String(context.arch);
  if (packedArch !== target.arch) throw new Error(`electron-builder packed ${packedArch}, not ${target.arch}.`);

  if (target.platform === "darwin") {
    const contents = path.dirname(resources);
    const bundleName = plistString(readFileSync(path.join(contents, "Info.plist"), "utf8"), "CFBundleName");
    const mismatched = macHelperNameMismatches(bundleName, readdirSync(path.join(contents, "Frameworks")));
    if (mismatched.length) throw new Error(`The helper apps aren't named after CFBundleName (${JSON.stringify(bundleName)}), so the app would trap at launch: ${mismatched.join(", ")}`);
  }

  for (const file of licenceFiles(target.platform, context.appOutDir, resources)) {
    if (!existsSync(file)) throw new Error(`${path.relative(context.appOutDir, file)} is missing from the package.`);
  }
  process.stdout.write(`packaging check: Resources/server matches dist/server, ${engine} is ${engineArch}, notices and Electron licences present\n`);
}

function run(command: string, args: string[], cwd: string): void {
  // npm is npm.cmd on Windows, which Node runs only through a shell; the arguments are fixed.
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.signal}).`);
}

async function main(): Promise<void> {
  const target = distTarget(process.argv.slice(2), process.platform, process.arch);
  if (!process.argv.includes("--prebuilt-server")) run("npm", ["run", "build:standalone"], root);
  if (!existsSync(path.join(serverBundle, "server-entry.js"))) throw new Error("dist/server is missing: run npm run build:standalone at the repo root.");
  await buildMain();
  const sections = writeNotices({ root, serverDir: serverBundle, mainMeta: path.join(desktop, "build", "main.meta.json") }, path.join(desktop, "build", "THIRD_PARTY_NOTICES.txt"));
  process.stdout.write(`THIRD_PARTY_NOTICES.txt: ${sections} sections\n`);
  const electron = JSON.parse(readFileSync(path.join(desktop, "node_modules", "electron", "package.json"), "utf8")) as { version: string };
  const signed = signingConfigured(process.env);
  process.stdout.write(`electron ${electron.version}, ${target.platform}-${target.arch}, ${signed ? "signed" : "unsigned (ad-hoc on macOS)"}\n`);
  const artifacts = await build({
    projectDir: desktop,
    targets: (target.platform === "darwin" ? Platform.MAC : Platform.WINDOWS).createTarget(null, target.arch === "arm64" ? Arch.arm64 : Arch.x64),
    publish: "never",
    config: { ...builderConfig(target, signed), afterPack: async (context) => afterPack(context, target) },
  });
  process.stdout.write(`${artifacts.map((a) => path.relative(desktop, a)).join("\n")}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  });
}
