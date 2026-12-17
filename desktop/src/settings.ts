// settings.json (§5): the persisted default port. #82 adds the interface and
// the last fingerprint shared.
import { randomAppPort, isAppPort } from "./ports";

export type Settings = { version: 1; port: number };

/** The settings in `text`, or null when missing, unreadable or invalid (then a new port is picked). */
export function parseSettings(text: string | null): Settings | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const v = value as { version?: unknown; port?: unknown };
  if (v.version !== 1 || !isAppPort(v.port)) return null;
  return { version: 1, port: v.port };
}

export type SettingsFs = {
  readText(file: string): string | null;
  /** Writes the whole file atomically, readable by the owner only. */
  writeText(file: string, text: string): void;
};

/** The settings, creating them (with a random default port) on first use or when damaged. */
export function loadSettings(file: string, fs: SettingsFs, random: () => number = Math.random): Settings {
  const existing = parseSettings(fs.readText(file));
  if (existing) return existing;
  const created: Settings = { version: 1, port: randomAppPort(random) };
  fs.writeText(file, `${JSON.stringify(created, null, 2)}\n`);
  return created;
}
