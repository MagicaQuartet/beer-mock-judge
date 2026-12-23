// The pure half of the licence notices generator (D9, design brief #61 §9).
// third-party-notices.ts does the reading and writing.

/** Licences the app may ship (D9). Anything else fails the build. */
export const ALLOWED_LICENCES = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD", "CC0-1.0", "BlueOak-1.0.0"]);

/**
 * Reviewed exceptions, by package name: a licence outside the allowlist that
 * this one package may still ship under, with its text included.
 * - caniuse-lite: browser-support data that Next traces into the bundle,
 *   CC-BY-4.0; attribution is the licence text plus the credit in
 *   `LICENCE_CREDITS`.
 */
export const LICENCE_EXCEPTIONS: Readonly<Record<string, string>> = { "caniuse-lite": "CC-BY-4.0" };

/**
 * Credits a licence requires beyond its text, by package name, printed in the
 * package's section. CC BY 4.0 §3(a)(1)(A) asks for the creator and a link to
 * the material, §3(a)(1)(B) for whether it was modified (PR #106 compliance
 * review).
 */
export const LICENCE_CREDITS: Readonly<Record<string, string>> = {
  "caniuse-lite":
    "caniuse-lite by Ben Briggs (https://github.com/browserslist/caniuse-lite), a reduced version of caniuse-db, " +
    "the browser-support data by Alexis Deveria and the caniuse.com contributors (https://caniuse.com), " +
    "licensed under CC BY 4.0; the files the build includes are shipped unmodified",
};

/**
 * Reviewed stand-ins for packages that ship no licence file of their own.
 * - @next/env: published from the vercel/next.js repo, whose licence is
 *   next's own `license.md`.
 * - client-only: published by the React team (its `bugs` and `homepage` point
 *   to facebook/react) with `"license": "MIT"`; React's MIT licence is used.
 */
export const LICENCE_TEXT_FROM: Readonly<Record<string, { from: string; why: string }>> = {
  "@next/env": { from: "next", why: "published from the vercel/next.js repository; no licence file of its own" },
  "client-only": { from: "react", why: "published by the React team, MIT; no licence file of its own" },
};

/** Packages the server entry inlines (esbuild), which the notices must name. */
export const ENTRY_PACKAGES = ["@peculiar/x509", "tsyringe", "asn1js", "tslib", "reflect-metadata", "@prisma/client"];

export type LockEntry = { version?: string; license?: unknown; dev?: boolean; optional?: boolean; devOptional?: boolean; name?: string };
export type Lockfile = { packages: Record<string, LockEntry> };
export type Package = { name: string; version: string; licence: string; dir: string };

/** `node_modules/a/node_modules/@b/c` → `@b/c`. */
export function packageNameOf(key: string): string {
  const at = key.lastIndexOf("node_modules/");
  return at === -1 ? key : key.slice(at + "node_modules/".length);
}

/** The licence field of a package.json or lockfile entry, as one SPDX expression, or "" when missing. */
export function licenceOf(field: unknown, licenses?: unknown): string {
  if (typeof field === "string") return field.trim();
  if (field && typeof field === "object" && typeof (field as { type?: unknown }).type === "string") return (field as { type: string }).type;
  if (Array.isArray(licenses)) {
    const types = licenses.map((l) => (l && typeof l === "object" ? (l as { type?: unknown }).type : l)).filter((t): t is string => typeof t === "string");
    if (types.length) return types.length === 1 ? types[0] : `(${types.join(" OR ")})`;
  }
  return "";
}

/**
 * The packages the root lockfile installs for production: neither dev nor
 * optional. Optional ones (sharp and its LGPL libvips, the SWC compilers) are
 * shipped only if Next traced them into the bundle, which the bundle walk
 * catches.
 */
export function productionClosure(lock: Lockfile): Array<{ key: string; name: string; version: string; licence: string }> {
  return Object.entries(lock.packages)
    .filter(([key, entry]) => key !== "" && key.includes("node_modules/") && !entry.dev && !entry.optional && !entry.devOptional)
    .map(([key, entry]) => ({ key, name: entry.name ?? packageNameOf(key), version: entry.version ?? "", licence: licenceOf(entry.license) }));
}

/** Whether an SPDX expression lets the package ship: any OR branch whose AND terms are all allowed. */
export function licenceAllowed(expression: string, name: string): boolean {
  const allowed = (id: string) => ALLOWED_LICENCES.has(id) || LICENCE_EXCEPTIONS[name] === id;
  const bare = expression.trim().replace(/^\((.*)\)$/, "$1");
  if (!bare || /[()]/.test(bare)) return false;
  return bare.split(/\s+OR\s+/).some((branch) => branch.split(/\s+AND\s+/).every((id) => allowed(id.trim())));
}

const CODE_FILE = /\.(js|cjs|mjs|json|ts|map)$/i;

/** A licence or copyright file at a package's top level. */
export function isLicenceFile(file: string): boolean {
  return /^(licen[cs]e|copying)(-[a-z0-9]+)?(\.[a-z0-9]+)?$/i.test(file) && !CODE_FILE.test(file);
}

/** A notice file to copy verbatim (Apache NOTICE, reflect-metadata's CopyrightNotice.txt). */
export function isNoticeFile(file: string): boolean {
  return /^(notice|copyrightnotice)(-[a-z0-9]+)?(\.[a-z0-9]+)?$/i.test(file) && !CODE_FILE.test(file);
}

/**
 * Names the licence of a text that came with no package.json licence field
 * (Next's vendored packages), or null when it isn't one of the allowed forms.
 */
export function classifyLicenceText(text: string): string | null {
  const t = text.replace(/\s+/g, " ");
  if (/advertising materials/i.test(t)) return null;
  if (/Apache License,? Version 2\.0/i.test(t)) return "Apache-2.0";
  if (/Permission is hereby granted, free of charge, to any person obtaining a copy/i.test(t)) return "MIT";
  if (/Permission to use, copy, modify, and\/?(or)? distribute this software for any purpose with or without fee is hereby granted/i.test(t)) {
    return /provided that the above copyright notice/i.test(t) ? "ISC" : "0BSD";
  }
  if (/Redistribution and use in source and binary forms, with or without modification, are permitted/i.test(t)) {
    return /Neither the name|names of (its|the) contributors/i.test(t) ? "BSD-3-Clause" : "BSD-2-Clause";
  }
  if (/CC0 1\.0 Universal/i.test(t)) return "CC0-1.0";
  if (/Blue Oak Model License/i.test(t)) return "BlueOak-1.0.0";
  return null;
}

export type Section = { title: string; licence: string; texts: Array<{ file: string; text: string }>; note?: string };

const RULE = "=".repeat(78);

/**
 * The file: a header, the app's own licence if given (first, outside the
 * sort), then one section per package, sorted, licence texts verbatim.
 */
export function renderNotices(sections: Section[], header: string, own?: Section): string {
  const sorted = [...sections].sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
  const parts = [header.trimEnd(), ""];
  for (const section of own ? [own, ...sorted] : sorted) {
    parts.push(RULE, `${section.title}`, `Licence: ${section.licence}`);
    if (section.note) parts.push(`Note: ${section.note}`);
    for (const { file, text } of section.texts) parts.push("", `--- ${file} ---`, text.replace(/\r\n/g, "\n").trimEnd());
    parts.push("");
  }
  return `${parts.join("\n")}\n`;
}
