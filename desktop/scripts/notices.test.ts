import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyLicenceText, isLicenceFile, isNoticeFile, licenceAllowed, licenceOf, packageNameOf, productionClosure, renderNotices } from "./notices-lib";
import { collectNotices, writeNotices } from "./third-party-notices";

const MIT = "MIT License\n\nCopyright (c) X\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software";
const APACHE = "                                 Apache License\n                           Version 2.0, January 2004\n";
const ISC = "Permission to use, copy, modify, and/or distribute this software for any\npurpose with or without fee is hereby granted, provided that the above\ncopyright notice and this permission notice appear in all copies.";
const ZERO_BSD = "Permission to use, copy, modify, and/or distribute this software for any\npurpose with or without fee is hereby granted.";
const BSD3 = "Redistribution and use in source and binary forms, with or without\nmodification, are permitted provided that ... Neither the name of";
const BSD4 = `${BSD3}\nAll advertising materials mentioning features or use of this software`;
const MPL = "Mozilla Public License Version 2.0\n==================================";

describe("notices-lib", () => {
  it("reads package names from lockfile keys", () => {
    expect(packageNameOf("node_modules/next/node_modules/postcss")).toBe("postcss");
    expect(packageNameOf("node_modules/@peculiar/x509")).toBe("@peculiar/x509");
  });

  it("reads every shape of licence field", () => {
    expect(licenceOf("MIT")).toBe("MIT");
    expect(licenceOf({ type: "ISC" })).toBe("ISC");
    expect(licenceOf(undefined, [{ type: "MIT" }, { type: "Apache-2.0" }])).toBe("(MIT OR Apache-2.0)");
    expect(licenceOf(undefined)).toBe("");
  });

  it("allows an expression only when one OR branch is all allowed; exceptions are per package", () => {
    expect(licenceAllowed("MIT", "x")).toBe(true);
    expect(licenceAllowed("(MIT OR GPL-3.0)", "x")).toBe(true);
    expect(licenceAllowed("Apache-2.0 AND LGPL-3.0-or-later AND MIT", "x")).toBe(false);
    expect(licenceAllowed("LGPL-3.0-or-later", "x")).toBe(false);
    expect(licenceAllowed("MPL-2.0", "x")).toBe(false);
    expect(licenceAllowed("", "x")).toBe(false);
    expect(licenceAllowed("SEE LICENSE IN LICENSE", "x")).toBe(false);
    expect(licenceAllowed("(MIT AND (ISC OR GPL-2.0))", "x")).toBe(false);
    expect(licenceAllowed("CC-BY-4.0", "caniuse-lite")).toBe(true);
    expect(licenceAllowed("CC-BY-4.0", "other")).toBe(false);
  });

  it("takes the production closure: neither dev nor optional", () => {
    const closure = productionClosure({
      packages: {
        "": {},
        "node_modules/a": { version: "1.0.0", license: "MIT" },
        "node_modules/b": { version: "1.0.0", dev: true },
        "node_modules/sharp-libvips": { version: "1.0.0", optional: true, license: "LGPL-3.0-or-later" },
        "node_modules/prisma": { version: "6.0.0", devOptional: true },
        "node_modules/a/node_modules/c": { version: "2.0.0", license: "ISC" },
        "packages/local": { version: "1.0.0" },
      },
    });
    expect(closure.map((p) => `${p.name}@${p.version} ${p.licence}`)).toEqual(["a@1.0.0 MIT", "c@2.0.0 ISC"]);
  });

  it("recognises licence and notice files", () => {
    for (const f of ["LICENSE", "license", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENSE-MIT.txt", "COPYING"]) expect(isLicenceFile(f), f).toBe(true);
    for (const f of ["license-checker.js", "licenses.json", "README.md", "package.json"]) expect(isLicenceFile(f), f).toBe(false);
    expect(isNoticeFile("NOTICE")).toBe(true);
    expect(isNoticeFile("CopyrightNotice.txt")).toBe(true);
  });

  it("classifies licence texts, refusing what it doesn't know", () => {
    expect(classifyLicenceText(MIT)).toBe("MIT");
    expect(classifyLicenceText(APACHE)).toBe("Apache-2.0");
    expect(classifyLicenceText(ISC)).toBe("ISC");
    expect(classifyLicenceText(ZERO_BSD)).toBe("0BSD");
    expect(classifyLicenceText(BSD3)).toBe("BSD-3-Clause");
    expect(classifyLicenceText(BSD4)).toBeNull();
    expect(classifyLicenceText(MPL)).toBeNull();
    expect(classifyLicenceText("All rights reserved.")).toBeNull();
  });

  it("renders sections sorted, texts verbatim, with LF line ends", () => {
    const out = renderNotices(
      [
        { title: "b@1", licence: "MIT", texts: [{ file: "LICENSE", text: "B\r\nline\n\n" }] },
        { title: "a@1", licence: "ISC", texts: [{ file: "LICENSE", text: "A" }], note: "n" },
      ],
      "HEADER",
    );
    expect(out.indexOf("a@1")).toBeLessThan(out.indexOf("b@1"));
    expect(out).toContain("Note: n");
    expect(out).toContain("B\nline\n");
    expect(out).not.toContain("\r");
    expect(out.startsWith("HEADER\n")).toBe(true);
  });
});

describe("collectNotices", () => {
  let root: string;
  const write = (rel: string, text: string) => {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const pkg = (dir: string, name: string, version: string, license?: string, licenceText: string | null = MIT) => {
    write(`${dir}/package.json`, JSON.stringify({ name, version, license }));
    if (licenceText !== null) write(`${dir}/LICENSE`, licenceText);
  };
  const lock = (packages: Record<string, object>) => write("package-lock.json", JSON.stringify({ packages: { "": {}, ...packages } }));
  const input = () => ({ root, serverDir: path.join(root, "dist", "server"), entryPackages: [] as string[] });

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "notices-"));
    lock({ "node_modules/a": { version: "1.0.0", license: "MIT" }, "node_modules/next": { version: "15.0.0", license: "MIT" }, "node_modules/opt": { version: "1.0.0", optional: true } });
    pkg("node_modules/a", "a", "1.0.0", "MIT");
    pkg("node_modules/next", "next", "15.0.0", "MIT");
    pkg("node_modules/opt", "opt", "1.0.0", "MIT");
    write("node_modules/next/dist/compiled/ws/LICENSE", MIT);
    write("node_modules/next/dist/compiled/og/LICENSE", MPL);
    write("node_modules/@prisma/engines/LICENSE", APACHE);
    write("node_modules/@prisma/engines-version/package.json", JSON.stringify({ version: "9.9.9" }));
    // The bundle: Next's trace leaves the licence files out.
    pkg("dist/server/node_modules/next", "next", "15.0.0", "MIT", null);
    pkg("dist/server/node_modules/opt", "opt", "1.0.0", "MIT", null);
    write("dist/server/node_modules/next/dist/compiled/ws/index.js", "");
    write("dist/server/src/generated/prisma/libquery_engine-darwin-arm64.dylib.node", "");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("lists the closure, the shipped optional and vendored packages and the engine, but not unshipped vendored code", () => {
    const titles = collectNotices(input()).map((s) => s.title);
    expect(titles).toEqual(
      expect.arrayContaining(["a@1.0.0", "next@15.0.0", "opt@1.0.0", "next/dist/compiled/ws", "Prisma query engine (libquery_engine-darwin-arm64.dylib.node, @prisma/engines-version 9.9.9)"]),
    );
    expect(titles).not.toContain("next/dist/compiled/og");
    const out = path.join(root, "out.txt");
    writeNotices(input(), out);
    expect(readFileSync(out, "utf8")).toContain("Apache License");
    expect(readFileSync(out, "utf8")).not.toContain(root);
  });

  it("fails closed on a package with no licence text", () => {
    rmSync(path.join(root, "node_modules/a/LICENSE"));
    expect(() => collectNotices(input())).toThrow("a@1.0.0 (lockfile): no licence file");
  });

  it("uses a reviewed stand-in for a package that ships no licence file", () => {
    lock({ "node_modules/client-only": { version: "0.0.1" }, "node_modules/react": { version: "19.0.0" }, "node_modules/next": { version: "15.0.0" } });
    pkg("node_modules/client-only", "client-only", "0.0.1", "MIT", null);
    pkg("node_modules/react", "react", "19.0.0", "MIT");
    rmSync(path.join(root, "dist/server/node_modules/opt"), { recursive: true });
    const section = collectNotices(input()).find((s) => s.title === "client-only@0.0.1");
    expect(section?.texts[0].file).toBe("react/LICENSE");
    expect(section?.note).toContain("React");
  });

  it("credits caniuse-lite as CC BY 4.0 asks: creator, source, and that it is a reduced caniuse-db", () => {
    lock({ "node_modules/caniuse-lite": { version: "1.0.1" }, "node_modules/next": { version: "15.0.0" } });
    pkg("node_modules/caniuse-lite", "caniuse-lite", "1.0.1", "CC-BY-4.0", "Attribution 4.0 International");
    rmSync(path.join(root, "dist/server/node_modules/opt"), { recursive: true });
    const sections = collectNotices(input());
    const section = sections.find((s) => s.title === "caniuse-lite@1.0.1");
    expect(section?.licence).toBe("CC-BY-4.0");
    // The credit is caniuse-lite's alone: another package gets no note from it.
    expect(sections.find((s) => s.title === "next@15.0.0")?.note).toBeUndefined();
    for (const part of ["Ben Briggs", "https://github.com/browserslist/caniuse-lite", "reduced version of caniuse-db", "Alexis Deveria", "https://caniuse.com", "unmodified"]) {
      expect(section?.note).toContain(part);
    }
  });

  it("fails closed on a licence outside the allowlist", () => {
    pkg("node_modules/a", "a", "1.0.0", "GPL-3.0-only");
    expect(() => collectNotices(input())).toThrow("licence GPL-3.0-only is not allowed");
  });

  it("fails closed on a shipped vendored licence it can't name", () => {
    write("dist/server/node_modules/next/dist/compiled/og/index.js", "");
    expect(() => collectNotices(input())).toThrow("next/dist/compiled/og/LICENSE: not a licence on the allowlist");
  });

  it("fails closed on a bundled package with no installed copy", () => {
    pkg("dist/server/node_modules/ghost", "ghost", "1.0.0", "MIT", null);
    expect(() => collectNotices(input())).toThrow("ghost@1.0.0 (bundle): no installed copy");
  });

  it("fails closed without the engine, and when an inlined entry package is missing", () => {
    rmSync(path.join(root, "dist/server/src"), { recursive: true });
    expect(() => collectNotices({ ...input(), entryPackages: ["tsyringe"] })).toThrow(/no Prisma query engine[\s\S]*tsyringe: inlined into server-entry.js/);
  });

  it("copies NOTICE files verbatim", () => {
    write("node_modules/a/NOTICE", "Notice text");
    const section = collectNotices(input()).find((s) => s.title === "a@1.0.0");
    expect(section?.texts.map((t) => t.file)).toEqual(["LICENSE", "NOTICE"]);
  });
});
