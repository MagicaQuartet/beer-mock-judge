// Rewrites the SQLite database file with only its live rows (#93).
//
// Prisma's SQLite is built without SECURE_DELETE, so a deleted or replaced
// row's bytes stay in the file's free space (a freed page, or the slack
// inside a page) until SQLite happens to reuse it. `deleteUserAccount` zeroes
// what its own transaction deletes (`PRAGMA secure_delete=ON`), but not the
// earlier versions an update left behind (a sheet's earlier draft text, a
// replaced critique) nor rows deleted before that fix. VACUUM leaves none of
// them in the file: it copies the live rows into a temporary database and
// writes that back over the file, which it then truncates.
//
// Run after each account deletion (`deleteAccount`) and at every standalone
// start (`bootstrapDatabase`), which retries one that failed. Never inside a
// transaction (SQLite refuses) or a migration (invariants/db.md). It needs
// free disk space of about twice the file (the temporary copy and the
// rollback journal), and those two files are unlinked when it ends, not
// overwritten: the claim is about the database file only.
import type { PrismaClient } from "@/generated/prisma/client";

export type VacuumResult = { ok: true } | { ok: false; error: unknown };

/** VACUUM the database. Never throws: a failure (a full disk, another program's lock) comes back as `ok: false`. */
export async function vacuumDatabase(db: Pick<PrismaClient, "$executeRaw">): Promise<VacuumResult> {
  try {
    await db.$executeRaw`VACUUM`;
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}
