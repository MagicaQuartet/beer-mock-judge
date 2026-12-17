import { describe, expect, it } from "vitest";
import { canViewCritiques, canViewEntryResults, canViewSheet, visibleEntryResults } from "./visibility";

const ROOMS = ["LOBBY", "JUDGING", "CLOSED", "TERMINATED"];
const ENTRIES = ["PENDING", "JUDGING", "REVEALED", "FINALIZED"];

describe("canViewSheet", () => {
  it("always shows the viewer their own sheet, in every room and entry status", () => {
    for (const roomStatus of ROOMS) {
      for (const entryStatus of ENTRIES) {
        expect(canViewSheet({ roomStatus, entryStatus, viewerUserId: "me", authorUserId: "me" })).toBe(true);
      }
    }
  });

  it.each(["PENDING", "JUDGING"])("hides other judges' sheets while the entry is %s (blind)", (entryStatus) => {
    for (const roomStatus of ROOMS) {
      expect(canViewSheet({ roomStatus, entryStatus, viewerUserId: "me", authorUserId: "other" })).toBe(false);
    }
  });

  it.each([
    ["JUDGING", "REVEALED"],
    ["JUDGING", "FINALIZED"],
    ["CLOSED", "FINALIZED"],
  ])("shows other judges' sheets in a %s room once the entry is %s", (roomStatus, entryStatus) => {
    expect(canViewSheet({ roomStatus, entryStatus, viewerUserId: "me", authorUserId: "other" })).toBe(true);
  });

  it.each(["REVEALED", "FINALIZED"])("hides other judges' %s sheets once the room is TERMINATED", (entryStatus) => {
    expect(
      canViewSheet({ roomStatus: "TERMINATED", entryStatus, viewerUserId: "me", authorUserId: "other" }),
    ).toBe(false);
  });
});

describe("canViewEntryResults", () => {
  it.each([
    ["LOBBY", true],
    ["JUDGING", true],
    ["CLOSED", true],
    ["TERMINATED", false],
  ] as const)("is %s → %s", (roomStatus, expected) => {
    expect(canViewEntryResults(roomStatus)).toBe(expected);
  });
});

describe("canViewCritiques (#43)", () => {
  it("holds exactly for a FINALIZED entry in a JUDGING or CLOSED room", () => {
    const allowed: string[] = [];
    for (const roomStatus of ROOMS) {
      for (const entryStatus of ENTRIES) {
        if (canViewCritiques(roomStatus, entryStatus)) allowed.push(`${roomStatus}/${entryStatus}`);
      }
    }
    expect(allowed).toEqual(["JUDGING/FINALIZED", "CLOSED/FINALIZED"]);
  });

  it("fails closed on an unknown status", () => {
    expect(canViewCritiques("ARCHIVED", "FINALIZED")).toBe(false);
    expect(canViewCritiques("CLOSED", "DONE")).toBe(false);
  });
});

describe("visibleEntryResults", () => {
  const columns = { consensusScore: 41, consensusSummary: "요약", place: 2 };

  it.each(["LOBBY", "JUDGING", "CLOSED"])("shows a FINALIZED entry's consensus and place in a %s room", (roomStatus) => {
    expect(visibleEntryResults(roomStatus, { status: "FINALIZED", ...columns })).toEqual({
      consensus: { score: 41, summary: "요약" },
      place: 2,
    });
  });

  it("shows nothing in a TERMINATED room, even for a FINALIZED entry whose columns are set", () => {
    expect(visibleEntryResults("TERMINATED", { status: "FINALIZED", ...columns })).toEqual({ consensus: null, place: null });
  });

  it.each(["PENDING", "JUDGING", "REVEALED"])("shows nothing for a %s entry, even if the columns are set", (status) => {
    expect(visibleEntryResults("CLOSED", { status, ...columns })).toEqual({ consensus: null, place: null });
  });

  it("a FINALIZED entry with no consensus score (solo room) still shows its place", () => {
    expect(
      visibleEntryResults("CLOSED", { status: "FINALIZED", consensusScore: null, consensusSummary: null, place: 1 }),
    ).toEqual({ consensus: null, place: 1 });
  });
});
