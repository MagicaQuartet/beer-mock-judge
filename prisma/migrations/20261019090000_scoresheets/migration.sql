-- AlterTable
ALTER TABLE "Entry" ADD COLUMN "finalizedAt" DATETIME;
ALTER TABLE "Entry" ADD COLUMN "revealedAt" DATETIME;

-- CreateTable
CREATE TABLE "Scoresheet" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "entryId" TEXT NOT NULL,
    "participantId" TEXT NOT NULL,
    "aromaScore" INTEGER,
    "aromaComment" TEXT NOT NULL DEFAULT '',
    "appearanceScore" INTEGER,
    "appearanceComment" TEXT NOT NULL DEFAULT '',
    "flavorScore" INTEGER,
    "flavorComment" TEXT NOT NULL DEFAULT '',
    "mouthfeelScore" INTEGER,
    "mouthfeelComment" TEXT NOT NULL DEFAULT '',
    "overallScore" INTEGER,
    "overallComment" TEXT NOT NULL DEFAULT '',
    "descriptors" TEXT NOT NULL DEFAULT '',
    "total" INTEGER NOT NULL DEFAULT 0,
    "submittedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Scoresheet_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "Entry" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Scoresheet_participantId_fkey" FOREIGN KEY ("participantId") REFERENCES "Participant" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ScoresheetRevision" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "scoresheetId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "aromaScore" INTEGER NOT NULL,
    "aromaComment" TEXT NOT NULL,
    "appearanceScore" INTEGER NOT NULL,
    "appearanceComment" TEXT NOT NULL,
    "flavorScore" INTEGER NOT NULL,
    "flavorComment" TEXT NOT NULL,
    "mouthfeelScore" INTEGER NOT NULL,
    "mouthfeelComment" TEXT NOT NULL,
    "overallScore" INTEGER NOT NULL,
    "overallComment" TEXT NOT NULL,
    "descriptors" TEXT NOT NULL,
    "total" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ScoresheetRevision_scoresheetId_fkey" FOREIGN KEY ("scoresheetId") REFERENCES "Scoresheet" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "Scoresheet_participantId_idx" ON "Scoresheet"("participantId");

-- CreateIndex
CREATE UNIQUE INDEX "Scoresheet_entryId_participantId_key" ON "Scoresheet"("entryId", "participantId");

-- CreateIndex
CREATE UNIQUE INDEX "ScoresheetRevision_scoresheetId_revision_key" ON "ScoresheetRevision"("scoresheetId", "revision");
