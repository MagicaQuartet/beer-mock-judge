-- CreateTable
CREATE TABLE "SheetCritique" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sheetId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "aromaNote" TEXT NOT NULL DEFAULT '',
    "appearanceNote" TEXT NOT NULL DEFAULT '',
    "flavorNote" TEXT NOT NULL DEFAULT '',
    "mouthfeelNote" TEXT NOT NULL DEFAULT '',
    "overallNote" TEXT NOT NULL DEFAULT '',
    "generalNote" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "SheetCritique_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "Scoresheet" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SheetCritique_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "Participant" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "SheetCritique_authorId_idx" ON "SheetCritique"("authorId");

-- CreateIndex
CREATE UNIQUE INDEX "SheetCritique_sheetId_authorId_key" ON "SheetCritique"("sheetId", "authorId");

