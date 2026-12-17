// macOS only, in CI after a failed in-app smoke; never on the developer's
// machine (profile "Agent safety"). Narrows down why the packaged app traps
// at launch:
//
//   node smoke/mac-launch-probe.mjs --app <packaged executable> --electron <npm Electron> --dir <absolute folder>
//
// Ruled out on earlier runs: the runner (Aqua session, a stock Electron
// reaches ready), the main process code (it passes the smoke unpackaged under
// the npm Electron), the fd limit, the asar and Node fuses, and the bundle ID
// (the single-instance lock is taken, then the app traps before `ready`).
// Left: the bundle's names. electron-builder names the helper apps after
// productName in NFD (맥주 모의 심사 Helper.app), while CFBundleName, through which
// Electron finds them, is NFC. Each variant below is a re-signed copy:
//   A. the packaged app, helpers renamed to NFC;
//   B. the packaged app, CFBundleName and helpers ASCII (BeerMockJudge);
//   C. the packaged app without Resources/server;
//   D. the npm Electron.app renamed the way electron-builder renames ours
//      (CFBundleName 맥주 모의 심사 in NFC, helpers in NFD), with a main that quits
//      at `ready`;
//   E. the npm Electron.app with CFBundleName and helpers both in NFC.
// A start still running after 20 s counts as started.
//
// On PR #91 (run 49971954853, macOS arm64): A, B and E started (A and B ran
// the whole smoke); C and D trapped like the package. Electron needs
// CFBundleName and the helper names spelled with the same bytes, which
// `mac.extendInfo.CFBundleName` (NFD) now gives and afterPack checks.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || !process.argv[i + 1]) throw new Error(`missing ${name}`);
  return process.argv[i + 1];
}

const appBundle = path.resolve(arg("--app"), "..", "..", "..");
const electronBundle = path.resolve(arg("--electron"), "..", "..", "..");
const dir = arg("--dir");
mkdirSync(dir, { recursive: true });
const NAME = "맥주 모의 심사";

function sh(file, args) {
  const r = spawnSync(file, args, { encoding: "utf8", timeout: 180_000 });
  if (r.status !== 0) throw new Error(`${path.basename(file)} ${args.slice(0, 3).join(" ")}: ${r.status} ${r.stderr.slice(-500)}`);
  return r.stdout;
}
const setPlist = (plist, key, value) => sh("/usr/bin/plutil", ["-replace", key, "-string", value, plist]);
const hex = (s) => Buffer.from(s).toString("hex");
// Through a temporary name: APFS treats two spellings of one name as the same file, and rename(2) of a file onto itself does nothing.
function move(from, to) {
  renameSync(from, `${from}.renaming`);
  renameSync(`${from}.renaming`, to);
}

/** Renames the helper apps whose name (compared in NFC) starts with `from`, and sets CFBundleName. */
function rename(bundle, from, helperName, bundleName) {
  const frameworks = path.join(bundle, "Contents", "Frameworks");
  for (const entry of readdirSync(frameworks)) {
    const m = /^(.*) Helper( \((?:GPU|Plugin|Renderer)\))?\.app$/.exec(entry.normalize("NFC"));
    if (!m || m[1] !== from.normalize("NFC")) continue;
    const suffix = m[2] ?? "";
    const target = path.join(frameworks, `${helperName} Helper${suffix}.app`);
    move(path.join(frameworks, entry), target);
    const macos = path.join(target, "Contents", "MacOS");
    const [exe] = readdirSync(macos);
    move(path.join(macos, exe), path.join(macos, `${helperName} Helper${suffix}`));
    const plist = path.join(target, "Contents", "Info.plist");
    setPlist(plist, "CFBundleExecutable", `${helperName} Helper${suffix}`);
    setPlist(plist, "CFBundleName", `${helperName} Helper${suffix}`);
  }
  setPlist(path.join(bundle, "Contents", "Info.plist"), "CFBundleName", bundleName);
}

function variant(label, source, prepare, exeName, args, env) {
  const copy = path.join(dir, label, path.basename(source));
  try {
    rmSync(path.dirname(copy), { recursive: true, force: true });
    mkdirSync(path.dirname(copy), { recursive: true });
    sh("/usr/bin/ditto", [source, copy]);
    prepare(copy);
  } catch (error) {
    process.stdout.write(`== ${label}: setup failed: ${error.message}\n`);
    return;
  }
  // codesign died with SIGBUS on a test bundle with NFC Hangul helper names:
  // report it and launch anyway (x64 runs unsigned code; arm64 then kills it).
  const signed = spawnSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", copy], { encoding: "utf8", timeout: 180_000 });
  if (signed.status !== 0) process.stdout.write(`== ${label}: codesign --deep: status ${signed.status} signal ${signed.signal} ${signed.stderr.slice(-400)}\n`);
  const names = readdirSync(path.join(copy, "Contents", "Frameworks")).filter((n) => n.includes("Helper")).map((n) => `${n} (${hex(n).slice(0, 24)}…)`);
  const t = Date.now();
  const r = spawnSync(path.join(copy, "Contents", "MacOS", exeName), args, {
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1", ...env },
    encoding: "utf8",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  const outcome = r.error?.code === "ETIMEDOUT" ? "still running after 20 s (started; killed)" : `status ${r.status} signal ${r.signal} after ${Date.now() - t} ms`;
  process.stdout.write(`== ${label}: ${outcome}\nhelpers: ${names.join(", ")}\nstdout: ${(r.stdout ?? "").slice(-300)}\nstderr: ${(r.stderr ?? "").slice(-800)}\n`);
}

const smokeEnv = (label) => ({ BEER_MOCK_JUDGE_SMOKE_DIR: path.join(dir, `${label} data`) });
variant("A packaged, helpers NFC", appBundle, (c) => rename(c, NAME, NAME.normalize("NFC"), NAME.normalize("NFC")), "BeerMockJudge", [], smokeEnv("A"));
variant("B packaged, names ASCII", appBundle, (c) => rename(c, NAME, "BeerMockJudge", "BeerMockJudge"), "BeerMockJudge", [], smokeEnv("B"));
variant("C packaged, no Resources-server", appBundle, (c) => rmSync(path.join(c, "Contents", "Resources", "server"), { recursive: true }), "BeerMockJudge", [], smokeEnv("C"));

const probeMain = path.join(dir, "probe-main.cjs");
writeFileSync(probeMain, `const { app } = require("electron");\napp.whenReady().then(() => { console.log("probe: ready"); app.quit(); });\n`);
variant("D npm Electron, CFBundleName NFC, helpers NFD", electronBundle, (c) => rename(c, "Electron", NAME.normalize("NFD"), NAME.normalize("NFC")), "Electron", [probeMain], {});
variant("E npm Electron, CFBundleName and helpers NFC", electronBundle, (c) => rename(c, "Electron", NAME.normalize("NFC"), NAME.normalize("NFC")), "Electron", [probeMain], {});
