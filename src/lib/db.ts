import { existsSync } from "node:fs";
import path from "node:path";
import { PrismaClient } from "@/generated/prisma/client";
import { prismaSchemaDir, resolveSqliteUrl, withSqliteConnectionLimit } from "@/lib/database-url";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

// Resolve a relative `file:` DATABASE_URL against `prisma/`, as the Prisma CLI
// does, so `next dev` opens the database that migrate and seed wrote (#22),
// and pin SQLite to one pooled connection so simultaneous transactions queue
// instead of timing out (withSqliteConnectionLimit).
export function datasourceUrl(url: string | undefined = process.env.DATABASE_URL): string | undefined {
  if (!url) return undefined;
  const resolved = resolveSqliteUrl(url, prismaSchemaDir());
  if (resolved !== url && !existsSync(path.join(prismaSchemaDir(), "schema.prisma"))) {
    // cwd is not the repo root (e.g. a standalone build): the relative path
    // probably points somewhere migrate and seed never wrote.
    console.warn(
      `DATABASE_URL is relative and was resolved against ${prismaSchemaDir()}, ` +
        "which has no schema.prisma. Use an absolute file: DATABASE_URL.",
    );
  }
  return withSqliteConnectionLimit(resolved);
}

function createClient(): PrismaClient {
  const url = datasourceUrl();
  return new PrismaClient(url ? { datasourceUrl: url } : undefined);
}

export const db = globalForPrisma.prisma ?? createClient();

/** Options for every interactive write transaction (see ./tx-options.ts). */
export { WRITE_TX_OPTIONS } from "@/lib/tx-options";

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;
