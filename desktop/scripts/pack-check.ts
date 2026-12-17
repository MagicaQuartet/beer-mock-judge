// The packaging checks (design brief #61 §4): the server tree in the app is
// byte-for-byte the bundle, its query engine is this platform's and arch's,
// and the licence files are where the app and the notices say they are.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Every file below `dir`, by its `/`-separated path, with its SHA-256. Refuses links and anything but files and folders. */
export function treeDigest(dir: string): Map<string, string> {
  const digest = new Map<string, string>();
  const walk = (rel: string) => {
    for (const name of readdirSync(path.join(dir, rel)).sort()) {
      const relPath = rel ? `${rel}/${name}` : name;
      const stat = lstatSync(path.join(dir, relPath));
      if (stat.isSymbolicLink()) throw new Error(`${relPath}: a link in the server tree`);
      if (stat.isDirectory()) walk(relPath);
      else if (stat.isFile()) digest.set(relPath, createHash("sha256").update(readFileSync(path.join(dir, relPath))).digest("hex"));
      else throw new Error(`${relPath}: not a file or a folder`);
    }
  };
  walk("");
  return digest;
}

/** What differs between two digests: missing, extra and changed files. */
export function compareTrees(expected: Map<string, string>, actual: Map<string, string>): string[] {
  const problems: string[] = [];
  for (const [file, hash] of expected) {
    if (!actual.has(file)) problems.push(`missing: ${file}`);
    else if (actual.get(file) !== hash) problems.push(`changed: ${file}`);
  }
  for (const file of actual.keys()) if (!expected.has(file)) problems.push(`extra: ${file}`);
  return problems;
}

/** The CPU a Mach-O (thin) or PE file is built for, or null. */
export function binaryArch(bytes: Uint8Array): "arm64" | "x64" | "other" | null {
  if (bytes.length < 64) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Mach-O 64-bit, little-endian: magic 0xfeedfacf, then cputype.
  if (view.getUint32(0, true) === 0xfeedfacf) {
    const cpu = view.getUint32(4, true);
    return cpu === 0x0100000c ? "arm64" : cpu === 0x01000007 ? "x64" : "other";
  }
  // PE: "MZ", the PE header offset at 0x3c, "PE\0\0", then the machine.
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) {
    const pe = view.getUint32(0x3c, true);
    if (pe + 6 > bytes.length || view.getUint32(pe, true) !== 0x00004550) return null;
    const machine = view.getUint16(pe + 4, true);
    return machine === 0x8664 ? "x64" : machine === 0xaa64 ? "arm64" : "other";
  }
  return null;
}

/** A `<string>` value of a top-level key in an XML property list (as electron-builder writes Info.plist). */
export function plistString(xml: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]*)</string>`).exec(xml);
  if (!m) return null;
  return m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

/**
 * The helper apps in Contents/Frameworks whose names don't start with
 * `<CFBundleName> Helper`, code unit for code unit. Electron finds its
 * helpers by CFBundleName; electron-builder names them in NFD on macOS while
 * writing CFBundleName as given (NFC), and with the two spelled differently
 * the app traps at launch, before any window (PR #91's runners).
 */
export function macHelperNameMismatches(bundleName: string | null, frameworkEntries: readonly string[]): string[] {
  if (bundleName === null) return ["Info.plist has no CFBundleName"];
  const helpers = frameworkEntries.filter((name) => / Helper( \([^)]*\))?\.app$/.test(name));
  if (helpers.length === 0) return ["no helper apps in Contents/Frameworks"];
  return helpers.filter((name) => !name.startsWith(`${bundleName} Helper`));
}

/**
 * Where the notices and Electron's licence files sit in a packaged app:
 * electron-builder 26 moves LICENSE.electron.txt and LICENSES.chromium.html
 * into Contents/Resources on macOS and leaves them beside the exe on Windows.
 */
export function licenceFiles(platform: "darwin" | "win32", appOutDir: string, resourcesDir: string): string[] {
  const electronDir = platform === "darwin" ? resourcesDir : appOutDir;
  return [path.join(resourcesDir, "THIRD_PARTY_NOTICES.txt"), path.join(electronDir, "LICENSE.electron.txt"), path.join(electronDir, "LICENSES.chromium.html")];
}
