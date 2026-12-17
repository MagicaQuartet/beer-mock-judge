import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Arch } from "electron-builder";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_FOLDER } from "../src/constants";
import { APP_NAME } from "../src/menu";
import { afterPack, APP_ID, builderConfig, distTarget, macSingletonSocketPath, PRODUCT_NAME, signingConfigured } from "./dist";
import { binaryArch, compareTrees, licenceFiles, macHelperNameMismatches, plistString, treeDigest } from "./pack-check";

const macho = (cpu: number) => {
  const b = new Uint8Array(64);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0xfeedfacf, true);
  v.setUint32(4, cpu, true);
  return b;
};
const pe = (machine: number) => {
  const b = new Uint8Array(256);
  const v = new DataView(b.buffer);
  b[0] = 0x4d;
  b[1] = 0x5a;
  v.setUint32(0x3c, 0x80, true);
  v.setUint32(0x80, 0x00004550, true);
  v.setUint16(0x84, machine, true);
  return b;
};

describe("distTarget", () => {
  it("builds this computer's arch only, dmg on macOS and x64 NSIS on Windows", () => {
    expect(distTarget(["--arch", "arm64"], "darwin", "arm64")).toEqual({ platform: "darwin", arch: "arm64" });
    expect(distTarget([], "darwin", "x64")).toEqual({ platform: "darwin", arch: "x64" });
    expect(distTarget(["--arch", "x64"], "win32", "x64")).toEqual({ platform: "win32", arch: "x64" });
    expect(() => distTarget(["--arch", "x64"], "darwin", "arm64")).toThrow("its own machine");
    expect(() => distTarget(["--arch", "arm64"], "win32", "arm64")).toThrow("x64 only");
    expect(() => distTarget(["--arch", "universal"], "darwin", "arm64")).toThrow("arm64 or x64");
    expect(() => distTarget(["--arch"], "darwin", "arm64")).toThrow("(missing)");
    expect(() => distTarget([], "linux", "x64")).toThrow("macOS or Windows");
  });
});

describe("product name", () => {
  it("is 맥주 모의 심사 wherever the app spells it, BeerMockJudge in ASCII, and never names BJCP (#100)", () => {
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")) as { name: string; productName: string };
    const config = builderConfig({ platform: "win32", arch: "x64" }, false);
    expect(PRODUCT_NAME).toBe("맥주 모의 심사");
    // Electron's app.name (the macOS app menu's roles) comes from package.json; the menus and dialogs say APP_NAME.
    expect(pkg.productName).toBe(PRODUCT_NAME);
    expect(APP_NAME).toBe(PRODUCT_NAME);
    expect(config.productName).toBe(PRODUCT_NAME);
    expect(config.copyright).toBe("Copyright © 2026 MagicaQuartet");
    expect(config.nsis?.shortcutName).toBe(PRODUCT_NAME);
    expect(config.executableName).toBe("BeerMockJudge");
    expect(APP_FOLDER).toBe("BeerMockJudge");
    for (const name of [PRODUCT_NAME, config.executableName, APP_FOLDER, APP_ID, pkg.name, config.copyright]) expect(String(name).toLowerCase()).not.toContain("bjcp");
  });
});

describe("APP_ID", () => {
  it("names the product, not BJCP", () => {
    expect(APP_ID).toBe("io.github.magicaquartet.beermockjudge");
    expect(APP_ID.toLowerCase()).not.toContain("bjcp");
    expect(builderConfig({ platform: "darwin", arch: "arm64" }, false).appId).toBe(APP_ID);
    expect(builderConfig({ platform: "win32", arch: "x64" }, false).appId).toBe(APP_ID);
  });

  it("keeps macOS's single-instance socket path within the 253 bytes Chromium allows there", () => {
    expect(macSingletonSocketPath("x").length).toBe(49 + 1 + 1 + 1 + 6 + "/SingletonSocket".length);
    expect(Buffer.byteLength(macSingletonSocketPath(APP_ID))).toBe(110);
    // SOCK_MAXADDRLEN (255) less sun_len and sun_family: Chromium 156's SockaddrUn on macOS.
    expect(Buffer.byteLength(macSingletonSocketPath(APP_ID))).toBeLessThanOrEqual(253);
  });
});

describe("macOS floor", () => {
  it("is macOS 13: Electron 44 dropped macOS 12", () => {
    for (const arch of ["arm64", "x64"] as const) {
      expect(builderConfig({ platform: "darwin", arch }, false).mac?.minimumSystemVersion).toBe("13.0");
    }
  });
});

describe("macOS bundle names", () => {
  const NFD = PRODUCT_NAME.normalize("NFD");
  const helpers = (name: string) => ["", " (GPU)", " (Plugin)", " (Renderer)"].map((s) => `${name} Helper${s}.app`);

  it("writes CFBundleName in NFD, the form electron-builder gives the helper apps", () => {
    const mac = builderConfig({ platform: "darwin", arch: "arm64" }, false).mac as { extendInfo?: Record<string, string> };
    expect(mac.extendInfo?.CFBundleName).toBe(NFD);
    expect(mac.extendInfo?.CFBundleName).not.toBe(PRODUCT_NAME.normalize("NFC"));
  });

  it("finds helper apps not named after CFBundleName code unit for code unit", () => {
    const entries = ["Electron Framework.framework", "Squirrel.framework", ...helpers(NFD)];
    expect(macHelperNameMismatches(NFD, entries)).toEqual([]);
    expect(macHelperNameMismatches(PRODUCT_NAME.normalize("NFC"), entries)).toEqual(helpers(NFD));
    expect(macHelperNameMismatches(null, entries)).toEqual(["Info.plist has no CFBundleName"]);
    expect(macHelperNameMismatches(NFD, ["Electron Framework.framework"])).toEqual(["no helper apps in Contents/Frameworks"]);
  });

  it("reads a string from an XML property list", () => {
    const xml = `<plist><dict><key>CFBundleDisplayName</key><string>x</string><key>CFBundleName</key>\n  <string>A &amp; B</string></dict></plist>`;
    expect(plistString(xml, "CFBundleName")).toBe("A & B");
    expect(plistString(xml, "CFBundleIdentifier")).toBeNull();
  });
});

describe("builderConfig", () => {
  it("names the artifacts as the issue asks", () => {
    const mac = builderConfig({ platform: "darwin", arch: "arm64" }, false);
    expect(mac.mac?.artifactName).toBe("BeerMockJudge-mac-${arch}.${ext}");
    expect(mac.dmg?.artifactName).toBe("BeerMockJudge-mac-${arch}.${ext}");
    expect(mac.nsis?.artifactName).toBe("BeerMockJudge-win-${arch}.${ext}");
    expect(mac.executableName).toBe("BeerMockJudge");
  });

  it("sets the fuses of §3: RunAsNode on for the server; NODE_OPTIONS, inspect, file:// privileges and cookie encryption off; asar only, checked", () => {
    expect(builderConfig({ platform: "darwin", arch: "arm64" }, false).electronFuses).toEqual({
      runAsNode: true,
      enableCookieEncryption: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      loadBrowserProcessSpecificV8Snapshot: false,
      grantFileProtocolExtraPrivileges: false,
      resetAdHocDarwinSignature: true,
    });
    expect(builderConfig({ platform: "darwin", arch: "x64" }, false).electronFuses?.resetAdHocDarwinSignature).toBe(false);
  });

  it("ad-hoc signs without credentials, and uses the hardened runtime only when signed", () => {
    expect(builderConfig({ platform: "darwin", arch: "arm64" }, false).mac).toMatchObject({ identity: "-", hardenedRuntime: false, entitlements: undefined });
    expect(builderConfig({ platform: "darwin", arch: "arm64" }, true).mac).toMatchObject({ identity: undefined, hardenedRuntime: true });
    expect(signingConfigured({})).toBe(false);
    expect(signingConfigured({ CSC_LINK: "x" })).toBe(true);
    expect(signingConfigured({ CSC_NAME: "Developer ID" })).toBe(true);
  });

  it("installs per user on Windows with shortcuts, and keeps the data on uninstall", () => {
    expect(builderConfig({ platform: "win32", arch: "x64" }, false).nsis).toMatchObject({
      perMachine: false,
      allowElevation: false,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      deleteAppDataOnUninstall: false,
    });
  });

  it("packages only the main process, with the notices as a resource and no rebuild", () => {
    const config = builderConfig({ platform: "win32", arch: "x64" }, false);
    expect(config.files).toEqual(["build/main.js", "package.json"]);
    expect(config.extraResources).toEqual([{ from: "build/THIRD_PARTY_NOTICES.txt", to: "THIRD_PARTY_NOTICES.txt" }]);
    expect(config.npmRebuild).toBe(false);
    expect(config.publish).toBeNull();
  });
});

describe("pack-check", () => {
  it("reads the CPU of Mach-O and PE files", () => {
    expect(binaryArch(macho(0x0100000c))).toBe("arm64");
    expect(binaryArch(macho(0x01000007))).toBe("x64");
    expect(binaryArch(pe(0x8664))).toBe("x64");
    expect(binaryArch(pe(0xaa64))).toBe("arm64");
    expect(binaryArch(pe(0x14c))).toBe("other");
    expect(binaryArch(new Uint8Array(64))).toBeNull();
    expect(binaryArch(new Uint8Array(3))).toBeNull();
  });

  it("puts Electron's licences in Resources on macOS and beside the exe on Windows", () => {
    expect(licenceFiles("darwin", "/o", "/o/A.app/Contents/Resources")).toEqual([
      "/o/A.app/Contents/Resources/THIRD_PARTY_NOTICES.txt",
      "/o/A.app/Contents/Resources/LICENSE.electron.txt",
      "/o/A.app/Contents/Resources/LICENSES.chromium.html",
    ]);
    expect(licenceFiles("win32", "/o", "/o/resources").map((f) => f.replaceAll("\\", "/"))).toEqual([
      "/o/resources/THIRD_PARTY_NOTICES.txt",
      "/o/LICENSE.electron.txt",
      "/o/LICENSES.chromium.html",
    ]);
  });

  it("finds missing, extra and changed files", () => {
    const a = new Map([
      ["x", "1"],
      ["y", "2"],
    ]);
    expect(compareTrees(a, new Map(a))).toEqual([]);
    expect(
      compareTrees(
        a,
        new Map([
          ["x", "9"],
          ["z", "3"],
        ]),
      ),
    ).toEqual(["changed: x", "missing: y", "extra: z"]);
  });
});

describe("afterPack", () => {
  let dir: string;
  const write = (rel: string, data: string | Uint8Array) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), data);
  };
  const context = (arch = Arch.arm64) => ({
    appOutDir: path.join(dir, "out"),
    electronPlatformName: "darwin",
    arch,
    packager: { getResourcesDir: (out: string) => path.join(out, "A.app", "Contents", "Resources") },
  });
  const target = { platform: "darwin", arch: "arm64" } as const;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "afterpack-"));
    write("bundle/server-entry.js", "entry");
    write("bundle/node_modules/next/package.json", "{}");
    write("bundle/src/generated/prisma/libquery_engine-darwin-arm64.dylib.node", macho(0x0100000c));
    for (const f of ["THIRD_PARTY_NOTICES.txt", "LICENSE.electron.txt", "LICENSES.chromium.html"]) write(`out/A.app/Contents/Resources/${f}`, "x");
    plist(PRODUCT_NAME.normalize("NFD"));
    for (const s of ["", " (GPU)", " (Plugin)", " (Renderer)"]) mkdirSync(path.join(dir, `out/A.app/Contents/Frameworks/${PRODUCT_NAME.normalize("NFD")} Helper${s}.app`), { recursive: true });
  });
  const plist = (name: string) => write("out/A.app/Contents/Info.plist", `<plist><dict><key>CFBundleName</key><string>${name}</string></dict></plist>`);
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("copies the server into Resources and checks it", () => {
    afterPack(context(), target, path.join(dir, "bundle"));
    expect(treeDigest(path.join(dir, "out/A.app/Contents/Resources/server"))).toEqual(treeDigest(path.join(dir, "bundle")));
  });

  it("refuses an engine built for another CPU", () => {
    write("bundle/src/generated/prisma/libquery_engine-darwin-arm64.dylib.node", macho(0x01000007));
    expect(() => afterPack(context(), target, path.join(dir, "bundle"))).toThrow("built for x64, not arm64");
  });

  it("refuses a bundle without this arch's engine, or a package of another arch", () => {
    expect(() => afterPack(context(), { platform: "darwin", arch: "x64" }, path.join(dir, "bundle"))).toThrow("No darwin-x64 Prisma query engine");
    expect(() => afterPack(context(Arch.x64), target, path.join(dir, "bundle"))).toThrow("packed x64, not arm64");
  });

  it("refuses a package missing a licence file", () => {
    rmSync(path.join(dir, "out/A.app/Contents/Resources/LICENSES.chromium.html"));
    expect(() => afterPack(context(), target, path.join(dir, "bundle"))).toThrow("LICENSES.chromium.html is missing");
  });

  it("refuses helper apps not named after CFBundleName (NFC name, NFD helpers)", () => {
    plist(PRODUCT_NAME.normalize("NFC"));
    expect(() => afterPack(context(), target, path.join(dir, "bundle"))).toThrow("helper apps aren't named after CFBundleName");
  });

  it("refuses links in the server tree", () => {
    if (process.platform === "win32") return;
    symlinkSync("/etc", path.join(dir, "bundle", "link"));
    expect(() => afterPack(context(), target, path.join(dir, "bundle"))).toThrow("a link in the server tree");
  });
});
