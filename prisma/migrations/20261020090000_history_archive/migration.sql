-- CreateTable
CREATE TABLE "InstanceMeta" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT DEFAULT 1,
    "instanceId" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "ArchivedSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "sourceInstanceId" TEXT NOT NULL,
    "sourceRoomId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "isSolo" BOOLEAN NOT NULL,
    "headName" TEXT NOT NULL,
    "exporterUsername" TEXT NOT NULL,
    "closedAt" DATETIME,
    "importedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ArchivedSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ArchivedEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "notes" TEXT,
    "styleId" TEXT NOT NULL,
    "styleName" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "consensusScore" INTEGER,
    "consensusSummary" TEXT,
    "place" INTEGER,
    CONSTRAINT "ArchivedEntry_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ArchivedSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ArchivedSheet" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "entryId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "author" TEXT NOT NULL,
    "isMine" BOOLEAN NOT NULL,
    "aromaScore" INTEGER,
    "aromaComment" TEXT NOT NULL,
    "appearanceScore" INTEGER,
    "appearanceComment" TEXT NOT NULL,
    "flavorScore" INTEGER,
    "flavorComment" TEXT NOT NULL,
    "mouthfeelScore" INTEGER,
    "mouthfeelComment" TEXT NOT NULL,
    "overallScore" INTEGER,
    "overallComment" TEXT NOT NULL,
    "descriptors" TEXT NOT NULL,
    "total" INTEGER NOT NULL,
    "submittedAt" DATETIME,
    "updatedAt" DATETIME NOT NULL,
    "sortAt" DATETIME NOT NULL,
    CONSTRAINT "ArchivedSheet_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "ArchivedEntry" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ArchivedRevision" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sheetId" TEXT NOT NULL,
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
    "createdAt" DATETIME NOT NULL,
    CONSTRAINT "ArchivedRevision_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "ArchivedSheet" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "ArchivedSession_userId_sourceInstanceId_sourceRoomId_key" ON "ArchivedSession"("userId", "sourceInstanceId", "sourceRoomId");

-- CreateIndex
CREATE UNIQUE INDEX "ArchivedEntry_sessionId_position_key" ON "ArchivedEntry"("sessionId", "position");

-- CreateIndex
CREATE INDEX "ArchivedSheet_entryId_idx" ON "ArchivedSheet"("entryId");

-- CreateIndex
CREATE UNIQUE INDEX "ArchivedRevision_sheetId_revision_key" ON "ArchivedRevision"("sheetId", "revision");

-- Seed this server's export identity (#36): 32 random hex characters. A copy
-- of the database file keeps the same id, as a backup should.
INSERT INTO "InstanceMeta" ("id", "instanceId") VALUES (1, lower(hex(randomblob(16))));
