/**
 * Narrow Prisma "known request" errors by their error code.
 *
 * These duck-type on `code` rather than `instanceof
 * Prisma.PrismaClientKnownRequestError`: the class identity differs between
 * the generated client and test doubles, and the codes are stable API.
 * See https://www.prisma.io/docs/orm/reference/error-reference.
 */
function hasPrismaCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === code;
}

/** P2002: a unique constraint failed (e.g. a taken username). */
export function isUniqueViolation(err: unknown): boolean {
  return hasPrismaCode(err, "P2002");
}

/** P2025: the record an operation depends on was not found (e.g. `update`/`delete` of a missing row). */
export function isRecordNotFound(err: unknown): boolean {
  return hasPrismaCode(err, "P2025");
}

/** P2003: a foreign key constraint failed (e.g. referencing a deleted parent, or deleting a Restrict-ed one). */
export function isForeignKeyViolation(err: unknown): boolean {
  return hasPrismaCode(err, "P2003");
}

/**
 * P1008 (operation timed out), P2024 (timed out waiting for a pooled
 * connection) and P2028 (transaction API error, e.g. a transaction that could
 * not start or expired while queued): the database was busy, nothing was
 * committed, and the same request can simply be retried. Actions report these
 * as a form error so the user's input survives, instead of a 500.
 * Initialization errors carry the code in `errorCode` rather than `code`.
 */
export function isBusyRetryable(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code, errorCode } = err as { code?: unknown; errorCode?: unknown };
  return [code, errorCode].some((c) => c === "P1008" || c === "P2024" || c === "P2028");
}

/** P2028: a transaction API error (an interactive transaction that couldn't start, timed out, or couldn't commit). */
export function isTransactionApiError(err: unknown): boolean {
  return hasPrismaCode(err, "P2028");
}

/**
 * SQLITE_FULL (13): the disk is full (or the database reached its page
 * limit). Prisma 6.19.3 reports it from a model query as an unknown request
 * error whose message carries `extended_code: 13` and SQLite's "database or
 * disk is full", and from a raw query as P2010 with `meta.code` "13" (run,
 * #93). Walks `cause`, as a wrapped error may carry it there.
 */
export function isDiskFull(err: unknown): boolean {
  for (let current = err, depth = 0; typeof current === "object" && current !== null && depth < 5; depth++) {
    const { meta, message, cause } = current as { meta?: { code?: unknown }; message?: unknown; cause?: unknown };
    if (meta?.code === "13") return true;
    if (typeof message === "string" && /database or disk is full|SQLITE_FULL|extended_code: 13\b/.test(message)) return true;
    current = cause;
  }
  return false;
}

/** The form error for `isBusyRetryable` failures in a form whose typed values are echoed back. */
export const BUSY_RETRY_MESSAGE = "요청이 몰려 처리하지 못했습니다. 입력한 내용은 그대로 있으니 잠시 후 다시 시도해 주세요.";

/** The same, for an action with no typed input to keep (a button, or a form that echoes nothing). */
export const BUSY_RETRY_ACTION_MESSAGE = "요청이 몰려 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.";
