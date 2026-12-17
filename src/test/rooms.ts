// Test fixtures for room tests against a real SQLite DB (createTestDb()).
// Not a test file: vitest only collects *.test.* / *.spec.*.
import type { PrismaClient } from "@/generated/prisma/client";
import { scoreTotal } from "@/lib/judging/scoring";
import { PARTICIPANT_ROLE, ROOM_STATUS, type RoomStatus } from "@/lib/rooms/status";

export const TEST_STYLES = [
  { id: "1A", categoryNumber: 1, categoryName: "Standard American Beer", name: "American Light Lager", sortOrder: 1 },
  { id: "21A", categoryNumber: 21, categoryName: "IPA", name: "American IPA", sortOrder: 2 },
];

export async function seedTestStyles(db: PrismaClient): Promise<void> {
  for (const style of TEST_STYLES) {
    await db.style.upsert({ where: { id: style.id }, create: style, update: {} });
  }
}

/** Remove every user and room (participants, entries and sessions cascade); styles stay. */
export async function resetRooms(db: PrismaClient): Promise<void> {
  await db.room.deleteMany();
  await db.user.deleteMany();
}

export async function makeUser(db: PrismaClient, username: string): Promise<{ id: string; username: string }> {
  return db.user.create({
    data: { username, passwordHash: "scrypt$test", adultAttestedAt: new Date() },
    select: { id: true, username: true },
  });
}

let codeCounter = 0;
/** A unique, well-formed invite code for fixtures. */
export function testInviteCode(): string {
  codeCounter += 1;
  return `TEST${String(codeCounter).padStart(6, "0")}`;
}

export async function makeRoom(
  db: PrismaClient,
  headUserId: string,
  options: {
    status?: RoomStatus;
    judges?: string[];
    entries?: number;
    inviteCode?: string | null;
    title?: string;
  } = {},
): Promise<{ id: string; inviteCode: string | null }> {
  const status = options.status ?? ROOM_STATUS.LOBBY;
  const entryStatus = status === ROOM_STATUS.LOBBY ? "PENDING" : "JUDGING";
  return db.room.create({
    data: {
      title: options.title ?? "테스트 플라이트",
      status,
      headUserId,
      inviteCode: options.inviteCode === undefined ? testInviteCode() : options.inviteCode,
      participants: {
        create: [
          { userId: headUserId, role: PARTICIPANT_ROLE.HEAD },
          ...(options.judges ?? []).map((userId) => ({ userId, role: PARTICIPANT_ROLE.JUDGE })),
        ],
      },
      entries: {
        create: Array.from({ length: options.entries ?? 0 }, (_, i) => ({
          position: i + 1,
          label: `출품 ${i + 1}`,
          styleId: TEST_STYLES[i % TEST_STYLES.length].id,
          status: entryStatus,
        })),
      },
    },
    select: { id: true, inviteCode: true },
  });
}

/** The fields tests compare before/after a rejected action to prove nothing changed. */
export async function roomSnapshot(db: PrismaClient, roomId: string) {
  return db.room.findUnique({
    where: { id: roomId },
    select: {
      status: true,
      version: true,
      inviteCode: true,
      headUserId: true,
      isSolo: true,
      closedAt: true,
      participants: { orderBy: { userId: "asc" }, select: { userId: true, role: true } },
      entries: {
        orderBy: { position: "asc" },
        select: {
          id: true,
          position: true,
          label: true,
          notes: true,
          styleId: true,
          status: true,
          finalizedAt: true,
          consensusScore: true,
          consensusSummary: true,
          place: true,
          sheets: {
            orderBy: { participantId: "asc" },
            select: {
              participantId: true,
              total: true,
              aromaComment: true,
              descriptors: true,
              submittedAt: true,
              revisions: { orderBy: { revision: "asc" }, select: { revision: true, total: true } },
              critiques: {
                orderBy: { authorId: "asc" },
                select: { authorId: true, aromaNote: true, generalNote: true, updatedAt: true },
              },
            },
          },
        },
      },
    },
  });
}

export const DEFAULT_SCORES = { aroma: 8, appearance: 2, flavor: 14, mouthfeel: 3, overall: 7 } as const; // 34

/**
 * A sheet by `userId` (a participant of the entry's room) for `entryId`.
 * `submitted` also writes revision 1 with the same content; `revisions` adds
 * later revisions with the given totals (flavor absorbs the difference).
 */
export async function makeSheet(
  db: PrismaClient,
  entryId: string,
  userId: string,
  options: { submitted?: boolean; comment?: string; flavor?: number; revisions?: number[] } = {},
): Promise<{ id: string; total: number }> {
  const entry = await db.entry.findUniqueOrThrow({ where: { id: entryId }, select: { roomId: true } });
  const participant = await db.participant.findUniqueOrThrow({
    where: { roomId_userId: { roomId: entry.roomId, userId } },
    select: { id: true },
  });
  const flavor = options.flavor ?? DEFAULT_SCORES.flavor;
  const content = {
    aromaScore: DEFAULT_SCORES.aroma,
    aromaComment: options.comment ?? "",
    appearanceScore: DEFAULT_SCORES.appearance,
    appearanceComment: "",
    flavorScore: flavor,
    flavorComment: "",
    mouthfeelScore: DEFAULT_SCORES.mouthfeel,
    mouthfeelComment: "",
    overallScore: DEFAULT_SCORES.overall,
    overallComment: "",
    descriptors: "",
    // Range-checked: an impossible fixture throws instead of storing a bad total.
    total: scoreTotal({ ...DEFAULT_SCORES, flavor }),
  };
  const sheet = await db.scoresheet.create({
    data: {
      entryId,
      participantId: participant.id,
      ...content,
      submittedAt: options.submitted ? new Date() : null,
      revisions: options.submitted ? { create: { revision: 1, ...content } } : undefined,
    },
    select: { id: true, total: true },
  });
  for (const [i, total] of (options.revisions ?? []).entries()) {
    const laterFlavor = flavor + (total - content.total);
    const later = { ...content, flavorScore: laterFlavor, total: scoreTotal({ ...DEFAULT_SCORES, flavor: laterFlavor }) };
    await db.scoresheetRevision.create({ data: { scoresheetId: sheet.id, revision: i + 2, ...later } });
    await db.scoresheet.update({ where: { id: sheet.id }, data: later });
  }
  return { id: sheet.id, total: (options.revisions ?? []).at(-1) ?? content.total };
}

/**
 * A critique (#43) of `sheetId` by `userId` (a participant of the sheet's
 * room), written directly: fixtures don't go through saveCritique's guard.
 */
export async function makeCritique(
  db: PrismaClient,
  sheetId: string,
  userId: string,
  notes: Partial<Record<"aromaNote" | "appearanceNote" | "flavorNote" | "mouthfeelNote" | "overallNote" | "generalNote", string>> = {},
): Promise<{ id: string }> {
  const sheet = await db.scoresheet.findUniqueOrThrow({ where: { id: sheetId }, select: { entry: { select: { roomId: true } } } });
  const author = await db.participant.findUniqueOrThrow({
    where: { roomId_userId: { roomId: sheet.entry.roomId, userId } },
    select: { id: true },
  });
  return db.sheetCritique.create({
    data: { sheetId, authorId: author.id, generalNote: "총평", ...notes },
    select: { id: true },
  });
}

/**
 * `count` submitted sheets by `userId`, cheaply: one CLOSED room they head with
 * `count` entries (more than the app's 20-entry cap; fixtures only), one sheet
 * per entry, the first entry's sheet newest (createdAt one minute apart).
 * Returns the entry ids, newest sheet first.
 *
 * For row-cap tests only: it writes submitted sheets with no revision 1, on
 * entries left JUDGING inside a CLOSED room, a state the app can't produce.
 * Don't use it where revisions, entry status or results matter.
 */
export async function makeManySheets(db: PrismaClient, userId: string, count: number): Promise<string[]> {
  const room = await makeRoom(db, userId, { status: ROOM_STATUS.CLOSED, entries: count, inviteCode: null, title: "많은 출품" });
  const participant = await db.participant.findUniqueOrThrow({
    where: { roomId_userId: { roomId: room.id, userId } },
    select: { id: true },
  });
  const entries = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" }, select: { id: true } });
  const start = Date.UTC(2026, 0, 1);
  await db.scoresheet.createMany({
    data: entries.map((entry, i) => ({
      entryId: entry.id,
      participantId: participant.id,
      total: 30,
      submittedAt: new Date(start - i * 60_000),
      createdAt: new Date(start - i * 60_000),
    })),
  });
  return entries.map((e) => e.id);
}
