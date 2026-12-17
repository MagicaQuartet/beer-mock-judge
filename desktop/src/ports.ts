// `PORT` selection (D4). Pure.
import { PORT_MAX, PORT_MIN, PORT_TRIES } from "./constants";

/** A port the shell may use as `PORT`: a whole number in `PORT_MIN`–`PORT_MAX`. */
export function isAppPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= PORT_MIN && value <= PORT_MAX;
}

/** The persisted default, picked once per install. `random` returns [0, 1). */
export function randomAppPort(random: () => number = Math.random): number {
  const span = PORT_MAX - PORT_MIN + 1;
  return PORT_MIN + Math.min(span - 1, Math.floor(random() * span));
}

/**
 * The ports one start tries in order on exit 23: the default, then the next
 * ones, wrapping from `PORT_MAX` to `PORT_MIN`, `PORT_TRIES` in all.
 */
export function portCandidates(base: number, tries: number = PORT_TRIES): number[] {
  if (!isAppPort(base)) throw new Error("The default port is out of range.");
  const span = PORT_MAX - PORT_MIN + 1;
  return Array.from({ length: Math.min(tries, span) }, (_, i) => PORT_MIN + ((base - PORT_MIN + i) % span));
}
