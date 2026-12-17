-- AlterTable
ALTER TABLE "ArchivedSession" ADD COLUMN "critiquesAsOf" DATETIME;
ALTER TABLE "ArchivedSession" ADD COLUMN "exportBytes" INTEGER;

-- AlterTable
ALTER TABLE "ArchivedSheet" ADD COLUMN "critiqueBytes" INTEGER NOT NULL DEFAULT 2;

-- CreateTable
CREATE TABLE "ArchivedCritique" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sheetId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "author" TEXT NOT NULL,
    "isMine" BOOLEAN NOT NULL,
    "aromaNote" TEXT NOT NULL,
    "appearanceNote" TEXT NOT NULL,
    "flavorNote" TEXT NOT NULL,
    "mouthfeelNote" TEXT NOT NULL,
    "overallNote" TEXT NOT NULL,
    "generalNote" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ArchivedCritique_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "ArchivedSheet" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "ArchivedCritique_sheetId_ordinal_key" ON "ArchivedCritique"("sheetId", "ordinal");

