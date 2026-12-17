// Idempotent seed: upserts the BJCP 2021 style reference (numbers + names
// only). Safe to run repeatedly; `npm run db:seed` or `prisma db seed`.
import { PrismaClient } from "@/generated/prisma/client";
import { seedStyles } from "@/lib/styles/db";

const prisma = new PrismaClient();

async function main() {
  const count = await seedStyles(prisma);
  console.log(`Seeded ${count} BJCP 2021 styles.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
