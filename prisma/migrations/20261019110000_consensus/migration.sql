-- AlterTable
ALTER TABLE "Entry" ADD COLUMN "consensusScore" INTEGER;
ALTER TABLE "Entry" ADD COLUMN "consensusSummary" TEXT;
ALTER TABLE "Entry" ADD COLUMN "place" INTEGER;

-- AlterTable
ALTER TABLE "Room" ADD COLUMN "closedAt" DATETIME;

-- CreateIndex
CREATE UNIQUE INDEX "Entry_roomId_place_key" ON "Entry"("roomId", "place");

