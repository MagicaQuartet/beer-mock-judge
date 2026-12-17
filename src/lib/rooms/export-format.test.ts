import { describe, expect, it } from "vitest";
import {
  asV1,
  at,
  content,
  fileCritique,
  fileDraft,
  fileEntry,
  fileSession,
  fileSheet,
  historyFile,
  manySessions,
  SOURCE_INSTANCE,
} from "@/test/history-file";
import { USERNAME_MAX } from "@/lib/auth/validation";
import { NOTE_MAX } from "@/lib/judging/critique";
import { CONSENSUS_MAX, CONSENSUS_MIN, SUMMARY_MAX } from "@/lib/judging/consensus";
import { DESCRIPTOR_KEYS } from "@/lib/judging/guide";
import { SECTION_MAX } from "@/lib/judging/scoring";
import { COMMENT_MAX, MAX_REVISIONS } from "@/lib/judging/validation";
import { ENTRY_LABEL_MAX, ENTRY_NOTES_MAX, MAX_ENTRIES, MAX_PARTICIPANTS, ROOM_TITLE_MAX } from "@/lib/rooms/validation";
import type { ExportCritique, ExportSheet, HistoryExport, ParsedHistoryExportV1 } from "./export-format";
import * as V1 from "./export-format";
import { historyExportSchema, historyExportV1Schema } from "./export-format";

// The strict file schemas (#36; v2 since #47): they are the importer's whole
// defence, so every rule gets an input only that rule rejects, and every cap
// is tested at N (accepted) and N+1 (rejected). The rules both versions share
// run against both readers (PR #49): each version wires them in on its own,
// so a rule left out of one version must fail here.

/** The latest schema (v2): for the critique rules, which only v2 has. */
const parses = (file: unknown) => historyExportSchema.safeParse(file).success;
/** The custom rules a file breaks, by message: to tell which rule refused it. */
const broken = (file: unknown) => (historyExportSchema.safeParse(file).error?.issues ?? []).map((i) => i.message);
const one = (patch: (f: HistoryExport) => void) => {
  const f = historyFile([fileSession("r1")]);
  patch(f);
  return f;
};
const cp = String.fromCodePoint;
/**
 * The fixture session with `critiques` on its first sheet (the exporter's,
 * submitted, on a FINALIZED entry of a CLOSED room) and `critiquesAsOf` set:
 * valid as long as the critiques are.
 */
const withCritiques = (critiques: ExportCritique[], patch: (f: HistoryExport) => void = () => {}) =>
  one((f) => {
    f.sessions[0].critiquesAsOf = at(500);
    f.sessions[0].entries[0].sheets[0].critiques = critiques;
    patch(f);
  });

/**
 * A reader under test: its schema, and how a v2 fixture becomes a file of its
 * version (asV1 drops the v2 fields). Every shared test builds the v2
 * fixture, patches it, then converts it, so the same input reaches each schema.
 */
type Reader = {
  version: number;
  check: (file: unknown) => { success: boolean; error?: { issues: { message: string }[] } };
  /** The parsed sessions, in the shape both versions share. */
  parse: (file: unknown) => Pick<ParsedHistoryExportV1, "sessions">;
  to: (file: HistoryExport) => object;
};
const READERS: [string, Reader][] = [
  ["v2", { version: 2, check: (f) => historyExportSchema.safeParse(f), parse: (f) => historyExportSchema.parse(f), to: (f) => f }],
  ["v1", { version: 1, check: (f) => historyExportV1Schema.safeParse(f), parse: (f) => historyExportV1Schema.parse(f), to: (f) => asV1(f) }],
];

describe("historyExportSchema: critiques on a valid file", () => {
  it("accepts critiques on any visible submitted sheet, by any participant, the exporter's included (#47)", () => {
    const file = withCritiques([fileCritique("other"), fileCritique("me", true)], (f) => {
      f.sessions[0].entries[0].sheets[1].critiques = [fileCritique("third"), fileCritique("me", true)];
    });
    expect(historyExportSchema.safeParse(file).error).toBeUndefined();
  });
});

describe("historyExportV1Schema: the frozen version 1 (#47)", () => {
  it("reads a v1 file, and nothing with a version other than 1", () => {
    const v1 = asV1(historyFile([fileSession("r1")]));
    expect(historyExportV1Schema.safeParse(v1).error).toBeUndefined();
    expect(historyExportV1Schema.safeParse({ ...v1, version: 2 }).success).toBe(false);
    // The latest schema doesn't read it either: each schema is pinned to its own version.
    expect(parses(v1)).toBe(false);
  });

  it("refuses the v2 fields, since its objects are strict", () => {
    const v1 = asV1(historyFile([fileSession("r1")]));
    expect(historyExportV1Schema.safeParse({ ...v1, sessions: [{ ...v1.sessions[0], critiquesAsOf: null }] }).success).toBe(false);
    const sheets = v1.sessions[0].entries[0].sheets;
    const withField = { ...v1, sessions: [{ ...v1.sessions[0], entries: [{ ...v1.sessions[0].entries[0], sheets: [{ ...sheets[0], critiques: [] }, sheets[1]] }] }] };
    expect(historyExportV1Schema.safeParse(withField).success).toBe(false);
  });
});

describe("historyExportSchema: critiques (v2, #47)", () => {
  it("cleans each note like the form field, and an invisible-only note becomes empty", () => {
    const parsed = historyExportSchema.parse(
      withCritiques([fileCritique("other", false, { notes: { aroma: `향${cp(0x202e)}\r\n좋음`, flavor: `${cp(0x200f)} ` } })]),
    );
    const { notes } = parsed.sessions[0].entries[0].sheets[0].critiques[0];
    expect(notes.aroma).toBe("향\n좋음");
    expect(notes.flavor).toBe("");
    expect(notes.general).toBe("other의 총평");
  });

  it("refuses a critique whose every note is invisible or empty", () => {
    const blank = { aroma: cp(0x202e), appearance: " ", flavor: "", mouthfeel: "\n", overall: cp(0x200b), general: "" };
    expect(parses(withCritiques([fileCritique("other", false, { notes: blank })]))).toBe(false);
    expect(parses(withCritiques([fileCritique("other", false, { notes: { ...blank, overall: "가" } })]))).toBe(true);
  });

  it(`caps each note at V2_NOTE_MAX (${V1.V2_NOTE_MAX}) code points, after cleaning`, () => {
    const atCap = "🍺".repeat(V1.V2_NOTE_MAX - 1) + `가${cp(0x202e)}`;
    for (const field of ["aroma", "appearance", "flavor", "mouthfeel", "overall", "general"] as const) {
      expect(parses(withCritiques([fileCritique("other", false, { notes: { [field]: atCap } })])), field).toBe(true);
      expect(parses(withCritiques([fileCritique("other", false, { notes: { [field]: atCap + "가" } })])), field).toBe(false);
    }
  });

  it("refuses a duplicate author on one sheet (the same author on two sheets is fine)", () => {
    expect(broken(withCritiques([fileCritique("other"), fileCritique("other")]))).toEqual(["critique authors"]);
    expect(
      parses(withCritiques([fileCritique("other")], (f) => (f.sessions[0].entries[0].sheets[1].critiques = [fileCritique("other")]))),
    ).toBe(true);
  });

  it("refuses two of the exporter's critiques on one sheet", () => {
    expect(broken(withCritiques([fileCritique("me", true), fileCritique("me2", true)]))).toEqual(["critique isMine"]);
  });

  it("refuses a critique on a draft", () => {
    const file = withCritiques([fileCritique("other")], (f) => (f.sessions[0].entries[0].sheets[0] = { ...fileDraft("me"), critiques: [fileCritique("other")] }));
    expect(broken(file)).toEqual(["critique on a draft"]);
    // The same draft with no critique is fine.
    expect(parses(withCritiques([], (f) => (f.sessions[0].entries[0].sheets[0] = fileDraft("me"))))).toBe(true);
  });

  it("refuses a critique on an entry that isn't FINALIZED", () => {
    const revealed = (critiques: ExportCritique[]) =>
      withCritiques(critiques, (f) => (f.sessions[0].entries[0].status = "REVEALED"));
    expect(parses(revealed([]))).toBe(true);
    expect(broken(revealed([fileCritique("other")]))).toEqual(["critique visibility"]);
  });

  it("refuses a critique in a TERMINATED session, whose critiquesAsOf must be null too", () => {
    const terminated = (critiques: ExportCritique[], asOf: string | null) =>
      one((f) => {
        f.sessions[0].status = "TERMINATED";
        f.sessions[0].critiquesAsOf = asOf;
        f.sessions[0].entries[0].sheets = [fileSheet("me", true, { critiques })];
      });
    expect(parses(terminated([], null))).toBe(true);
    expect(broken(terminated([], at(500)))).toEqual(["critiquesAsOf"]);
    expect(broken(terminated([fileCritique("other")], null))).toContain("critique visibility");
  });

  it("refuses critiques in a session without critiquesAsOf (a CLOSED session without critiques may have none)", () => {
    expect(parses(withCritiques([], (f) => (f.sessions[0].critiquesAsOf = null)))).toBe(true);
    expect(broken(withCritiques([fileCritique("other")], (f) => (f.sessions[0].critiquesAsOf = null)))).toEqual([
      "critiques without critiquesAsOf",
    ]);
  });

  it("accepts a critiquesAsOf after the file's exportedAt (PR #49: a re-export keeps the source server's stamp under its own clock)", () => {
    const asOf = (value: string) => withCritiques([fileCritique("other")], (f) => (f.sessions[0].critiquesAsOf = value));
    expect(broken(asOf(at(1000)))).toEqual([]);
    expect(broken(asOf(new Date(Date.parse(at(1000)) + 1).toISOString()))).toEqual([]);
    // Years ahead too: the importer bounds it by its own clock (parseHistoryFile), not the schema.
    expect(broken(asOf("2999-12-31T23:59:59.999Z"))).toEqual([]);
  });

  it("caps a critique's author like a username, and needs one", () => {
    expect(parses(withCritiques([fileCritique("a".repeat(20))]))).toBe(true);
    expect(parses(withCritiques([fileCritique("a".repeat(21))]))).toBe(false);
    expect(parses(withCritiques([fileCritique(cp(0x202e))]))).toBe(false);
  });

  it("refuses a malformed critique date", () => {
    expect(parses(withCritiques([{ ...fileCritique("other"), updatedAt: "yesterday" }]))).toBe(false);
  });

  it.each([
    ["critique", (f: HistoryExport) => Object.assign(f.sessions[0].entries[0].sheets[0].critiques[0], { id: "c1" })],
    ["critique notes", (f: HistoryExport) => Object.assign(f.sessions[0].entries[0].sheets[0].critiques[0].notes, { extra: "x" })],
  ])("rejects an unknown key on the %s", (_where, patch) => {
    const file = withCritiques([fileCritique("other")]);
    expect(parses(file)).toBe(true);
    patch(file);
    expect(parses(file)).toBe(false);
  });

  it("requires the critique fields: a v1-shaped session or sheet is refused", () => {
    expect(parses(one((f) => delete (f.sessions[0] as Partial<HistoryExport["sessions"][number]>).critiquesAsOf))).toBe(false);
    expect(parses(one((f) => delete (f.sessions[0].entries[0].sheets[0] as Partial<ExportSheet>).critiques))).toBe(false);
  });

  const critiquesBy = (n: number, prefix = "judge") => Array.from({ length: n }, (_, i) => fileCritique(`${prefix}${i}`));

  it("12 critiques per sheet, not 13", () => {
    expect(parses(withCritiques(critiquesBy(12)))).toBe(true);
    expect(parses(withCritiques(critiquesBy(13)))).toBe(false);
  });

  it("10,000 critiques in a file, not 10,001", () => {
    // 100 sessions × 20 entries × 1 sheet × 5 critiques.
    const file = bulk(100, 1);
    for (const session of file.sessions) {
      session.critiquesAsOf = at(500);
      for (const entry of session.entries) entry.sheets[0].critiques = critiquesBy(5);
    }
    expect(broken(file)).toEqual([]);
    file.sessions[0].entries[0].sheets[0].critiques.push(fileCritique("one-more"));
    expect(broken(file)).toEqual(["critiques"]);
  });
});

/** `sessions` sessions × 20 entries × 1 own sheet with `revisions` revisions each. */
function bulk(sessions: number, revisions: number) {
  return historyFile(
    Array.from({ length: sessions }, (_, s) =>
      fileSession(`bulk${s}`, {
        entries: Array.from({ length: 20 }, (_, e) => fileEntry(e + 1, [fileSheet("me", true, { revisions })])),
      }),
    ),
  );
}

describe.each(READERS)("the %s schema: the rules every version shares", (_name, reader) => {
  // Shadow the v2 helpers: the same fixture, converted to this version.
  const parses = (file: HistoryExport) => reader.check(reader.to(file)).success;
  const broken = (file: HistoryExport) => (reader.check(reader.to(file)).error?.issues ?? []).map((i) => i.message);

  describe("a valid file", () => {
    it("accepts the fixture file", () => {
      expect(reader.check(reader.to(historyFile([fileSession("r1")]))).error).toBeUndefined();
    });
  });

  describe("strict objects", () => {
    it.each([
      ["root", (f: HistoryExport) => Object.assign(f, { extra: 1 })],
      ["exporter", (f: HistoryExport) => Object.assign(f.exporter, { id: "u1" })],
      ["source", (f: HistoryExport) => Object.assign(f.source, { url: "x" })],
      ["session", (f: HistoryExport) => Object.assign(f.sessions[0], { inviteCode: "ABC" })],
      ["entry", (f: HistoryExport) => Object.assign(f.sessions[0].entries[0], { id: "e1" })],
      ["style", (f: HistoryExport) => Object.assign(f.sessions[0].entries[0].style, { description: "x" })],
      ["sheet", (f: HistoryExport) => Object.assign(f.sessions[0].entries[0].sheets[0], { userId: "u1" })],
      ["content", (f: HistoryExport) => Object.assign(f.sessions[0].entries[0].sheets[0].content, { x: 1 })],
      ["revision", (f: HistoryExport) => Object.assign(f.sessions[0].entries[0].sheets[0].revisions[0], { id: "r" })],
    ])("rejects an unknown key on the %s", (_where, patch) => {
      expect(parses(one(patch))).toBe(false);
    });

    it("rejects a wrong format or version", () => {
      expect(parses(one((f) => Object.assign(f, { format: "other" })))).toBe(false);
      const file = reader.to(historyFile([fileSession("r1")]));
      expect(reader.check(file).success).toBe(true);
      for (const version of [1, 2, 3].filter((v) => v !== reader.version)) {
        expect(reader.check({ ...file, version }).success, `version ${version}`).toBe(false);
      }
    });

    it("rejects a malformed instance or room id, and a duplicate session key", () => {
      expect(parses(one((f) => (f.source.instanceId = "A".repeat(32))))).toBe(false);
      expect(parses(one((f) => (f.sessions[0].sourceInstanceId = "a".repeat(31))))).toBe(false);
      expect(parses(one((f) => (f.sessions[0].sourceRoomId = "../x")))).toBe(false);
      expect(broken(historyFile([fileSession("r1"), fileSession("r1")]))).toEqual(["duplicate session"]);
      // Same room id from another server is a different session.
      expect(parses(historyFile([fileSession("r1"), fileSession("r1", { sourceInstanceId: "b".repeat(32) })]))).toBe(true);
    });
  });

  describe("scores and totals", () => {
    const withContent = (c: Partial<ExportSheet["content"]>) =>
      one((f) => {
        f.sessions[0].entries[0].sheets[0].content = content(c);
        f.sessions[0].entries[0].sheets[0].revisions[0].content = content(c) as never;
      });

    it("rejects a total that isn't the sum of the scores", () => {
      expect(parses(withContent({ total: 35 }))).toBe(false);
      expect(parses(withContent({ flavorScore: 15, total: 35 }))).toBe(true);
    });

    it("rejects a score outside its section, at the edge", () => {
      expect(parses(withContent({ aromaScore: 12, total: 38 }))).toBe(true);
      expect(parses(withContent({ aromaScore: 13, total: 39 }))).toBe(false);
      expect(parses(withContent({ aromaScore: -1, total: 25 }))).toBe(false);
      expect(parses(withContent({ aromaScore: 7.5, total: 33.5 }))).toBe(false);
    });

    it("allows null scores only in the exporter's own draft", () => {
      const draft = (isMine: boolean) =>
        one((f) => {
          f.sessions[0].entries[0].sheets[isMine ? 0 : 1] = {
            ...fileSheet(isMine ? "me" : "other", isMine),
            submittedAt: null,
            content: content({ aromaScore: null, total: 26 }),
            revisions: [],
          };
        });
      expect(parses(draft(true))).toBe(true);
      // Another judge's draft is never visible.
      expect(broken(draft(false))).toEqual(["draft"]);
      // A submitted sheet has every score.
      expect(broken(one((f) => (f.sessions[0].entries[0].sheets[0].content = content({ aromaScore: null, total: 26 }))))).toEqual([
        "submitted",
      ]);
      // A draft has no revisions.
      expect(broken(one((f) => Object.assign(f.sessions[0].entries[0].sheets[0], { submittedAt: null })))).toContain("draft");
    });

    it("revisions run 1..n and never have a null score", () => {
      expect(broken(one((f) => (f.sessions[0].entries[0].sheets[0].revisions[0].revision = 2)))).toEqual(["revisions"]);
      expect(
        parses(one((f) => (f.sessions[0].entries[0].sheets[0].revisions[0].content = content({ aromaScore: null, total: 26 }) as never))),
      ).toBe(false);
    });

    it("descriptors must be allowlisted keys, each once", () => {
      const withDescriptors = (d: string[]) => one((f) => (f.sessions[0].entries[0].sheets[0].content.descriptors = d));
      expect(parses(withDescriptors(["bready"]))).toBe(true);
      expect(parses(withDescriptors(["not-a-descriptor"]))).toBe(false);
      expect(parses(withDescriptors(["bready", "bready"]))).toBe(false);
    });

    it("the consensus score is 13..50", () => {
      const withScore = (score: number) =>
        one((f) => (f.sessions[0].entries[0].consensus = { score, summary: null }));
      expect([12, 13, 50, 51].map((s) => parses(withScore(s)))).toEqual([false, true, true, false]);
    });
  });

  describe("the visibility rules, re-checked on input", () => {
    it("results only on a FINALIZED entry outside a TERMINATED room", () => {
      const consensus = { score: 40, summary: "합의" };
      expect(parses(one((f) => Object.assign(f.sessions[0].entries[0], { consensus, place: 1 })))).toBe(true);
      expect(broken(one((f) => Object.assign(f.sessions[0].entries[0], { consensus, status: "REVEALED" })))).toEqual(["results"]);
      expect(broken(one((f) => Object.assign(f.sessions[0].entries[0], { place: 1, status: "REVEALED" })))).toEqual(["results"]);
      const terminated = (patch: object) =>
        one((f) => {
          f.sessions[0].status = "TERMINATED";
          f.sessions[0].entries[0].sheets = [fileSheet("me", true)];
          Object.assign(f.sessions[0].entries[0], patch);
        });
      expect(parses(terminated({}))).toBe(true);
      expect(broken(terminated({ consensus }))).toEqual(["results"]);
      expect(broken(terminated({ place: 1 }))).toEqual(["results"]);
    });

    it("another judge's sheet only once the entry is revealed, and never in a TERMINATED room", () => {
      expect(parses(one((f) => (f.sessions[0].entries[0].status = "REVEALED")))).toBe(true);
      expect(broken(one((f) => (f.sessions[0].entries[0].status = "JUDGING")))).toEqual(["visibility"]);
      // The exporter's own sheet on a JUDGING entry is fine.
      expect(
        parses(
          one((f) => {
            f.sessions[0].entries[0].status = "JUDGING";
            f.sessions[0].entries[0].sheets = [fileSheet("me", true)];
          }),
        ),
      ).toBe(true);
      expect(broken(one((f) => (f.sessions[0].status = "TERMINATED")))).toEqual(["visibility"]);
    });

    it("only CLOSED and TERMINATED sessions", () => {
      expect(parses(one((f) => Object.assign(f.sessions[0], { status: "JUDGING" })))).toBe(false);
    });

    it("at most one sheet of the exporter's per entry, one per author, positions and places unique", () => {
      expect(broken(one((f) => (f.sessions[0].entries[0].sheets[1].isMine = true)))).toEqual(["isMine"]);
      expect(broken(one((f) => (f.sessions[0].entries[0].sheets[1].author = "me")))).toEqual(["authors"]);
      const two = (a: object, b: object) =>
        historyFile([fileSession("r1", { entries: [fileEntry(1, [], a), fileEntry(2, [], b)] })]);
      expect(parses(two({}, {}))).toBe(true);
      expect(broken(two({}, { position: 1 }))).toEqual(["positions"]);
      expect(parses(two({ place: 1 }, { place: 2 }))).toBe(true);
      expect(broken(two({ place: 1 }, { place: 1 }))).toEqual(["places"]);
    });
  });

  describe("text is cleaned, then capped", () => {
    it("strips bidi and control characters and keeps line breaks only where multiline", () => {
      const parsed = reader.parse(
        reader.to(
          one((f) => {
            f.sessions[0].title = `악${cp(0x202e)}성${cp(0x0007)} 방`;
            f.sessions[0].entries[0].notes = `첫 줄\r\n둘째${cp(0x2066)} 줄`;
            f.sessions[0].entries[0].sheets[0].content.aromaComment = `향${cp(0x200f)}\n좋음`;
            f.sessions[0].entries[0].label = "한\n줄";
          }),
        ),
      );
      expect(parsed.sessions[0].title).toBe("악성 방");
      expect(parsed.sessions[0].entries[0].notes).toBe("첫 줄\n둘째 줄");
      expect(parsed.sessions[0].entries[0].sheets[0].content.aromaComment).toBe("향\n좋음");
      expect(parsed.sessions[0].entries[0].label).toBe("한 줄");
    });

    it.each([
      ["title", 60, (f: HistoryExport, s: string) => (f.sessions[0].title = s)],
      ["entry label", 60, (f: HistoryExport, s: string) => (f.sessions[0].entries[0].label = s)],
      ["notes", 200, (f: HistoryExport, s: string) => (f.sessions[0].entries[0].notes = s)],
      ["comment", 1000, (f: HistoryExport, s: string) => (f.sessions[0].entries[0].sheets[0].content.flavorComment = s)],
      ["consensus summary", 500, (f: HistoryExport, s: string) => (f.sessions[0].entries[0].consensus = { score: 40, summary: s })],
      ["author", 20, (f: HistoryExport, s: string) => (f.sessions[0].entries[0].sheets[1].author = s)],
      ["head name", 20, (f: HistoryExport, s: string) => (f.sessions[0].headName = s)],
      ["session exporter", 20, (f: HistoryExport, s: string) => (f.sessions[0].exportedBy = s)],
      ["exporter", 20, (f: HistoryExport, s: string) => (f.exporter.username = s)],
      ["style name", 100, (f: HistoryExport, s: string) => (f.sessions[0].entries[0].style.name = s)],
    ])("caps the %s at %i code points (after cleaning)", (_field, max, set) => {
      // Supplementary characters count once; invisible bidi controls not at all.
      const atCap = "🍺".repeat(max - 1) + `가${cp(0x202e)}`;
      expect(parses(one((f) => set(f, atCap)))).toBe(true);
      expect(parses(one((f) => set(f, atCap + "가")))).toBe(false);
    });

    it("requires visible text in the title, label, names and style name", () => {
      expect(parses(one((f) => (f.sessions[0].title = cp(0x202e))))).toBe(false);
      expect(parses(one((f) => (f.sessions[0].entries[0].label = " ")))).toBe(false);
      expect(parses(one((f) => (f.exporter.username = "")))).toBe(false);
    });

    it("rejects a malformed style id or date", () => {
      expect(parses(one((f) => (f.sessions[0].entries[0].style.id = "21a")))).toBe(false);
      expect(parses(one((f) => (f.sessions[0].closedAt = "yesterday")))).toBe(false);
    });
  });

  describe("caps at N and N+1", () => {
    it("200 sessions, not 201", () => {
      expect(parses(historyFile(manySessions(200)))).toBe(true);
      expect(parses(historyFile(manySessions(201)))).toBe(false);
    });

    it("20 entries per session, not 21", () => {
      const entries = (n: number) => Array.from({ length: n }, (_, i) => fileEntry(i + 1, []));
      expect(parses(historyFile([fileSession("r1", { entries: entries(20) })]))).toBe(true);
      expect(parses(historyFile([fileSession("r1", { entries: entries(21) })]))).toBe(false);
    });

    it("12 sheets per entry, not 13", () => {
      const sheets = (n: number) => [fileSheet("me", true), ...Array.from({ length: n - 1 }, (_, i) => fileSheet(`judge${i}`, false))];
      expect(parses(historyFile([fileSession("r1", { entries: [fileEntry(1, sheets(12))] })]))).toBe(true);
      expect(parses(historyFile([fileSession("r1", { entries: [fileEntry(1, sheets(13))] })]))).toBe(false);
    });

    it("20 revisions per sheet, not 21", () => {
      const withRevisions = (n: number) => historyFile([fileSession("r1", { entries: [fileEntry(1, [fileSheet("me", true, { revisions: n })])] })]);
      expect(parses(withRevisions(20))).toBe(true);
      expect(parses(withRevisions(21))).toBe(false);
    });

    it("2,000 sheets in a file, not 2,001", () => {
      const file = bulk(100, 1);
      expect(parses(file)).toBe(true);
      file.sessions[0].entries[0].sheets.push(fileSheet("other", false));
      expect(broken(file)).toEqual(["sheets"]);
    });

    it("10,000 revisions in a file, not 10,001", () => {
      const file = bulk(100, 5);
      expect(parses(file)).toBe(true);
      file.sessions[0].entries[0].sheets[0] = fileSheet("me", true, { revisions: 6 });
      expect(broken(file)).toEqual(["revisions"]);
    });
  });

  describe("rules only one input breaks (PR #37)", () => {
    it("a revision whose total isn't its own sum, with the sheet's content left valid", () => {
      expect(parses(one((f) => (f.sessions[0].entries[0].sheets[0].revisions[0].content.total = 35)))).toBe(false);
    });

    it("a single entry at position 21 (20 is fine)", () => {
      const placedAt = (position: number) => historyFile([fileSession("r1", { entries: [fileEntry(position, [])] })]);
      expect(parses(placedAt(20))).toBe(true);
      expect(parses(placedAt(21))).toBe(false);
      expect(parses(placedAt(0))).toBe(false);
    });

    it("a place of 21 (20 is fine)", () => {
      const placed = (place: number) => one((f) => (f.sessions[0].entries[0].place = place));
      expect(parses(placed(20))).toBe(true);
      expect(parses(placed(21))).toBe(false);
    });

    it("a session without its exporter", () => {
      expect(parses(one((f) => delete (f.sessions[0] as Partial<HistoryExport["sessions"][number]>).exportedBy))).toBe(false);
    });
  });
});

it("SOURCE_INSTANCE is a well-formed instance id (fixture sanity)", () => {
  expect(SOURCE_INSTANCE).toMatch(/^[0-9a-f]{32}$/);
});

describe("the v1 limits are frozen", () => {
  // If this fails, a live cap grew past what v1 files may hold (or a
  // descriptor key was added or renamed): older clones would refuse the new
  // files. Bump HISTORY_FORMAT_VERSION, or widen v1 on purpose.
  it("each live constant fits inside its v1 literal", () => {
    const pairs: [string, number, number][] = [
      ["USERNAME_MAX", USERNAME_MAX, V1.V1_USERNAME_MAX],
      ["ROOM_TITLE_MAX", ROOM_TITLE_MAX, V1.V1_ROOM_TITLE_MAX],
      ["ENTRY_LABEL_MAX", ENTRY_LABEL_MAX, V1.V1_ENTRY_LABEL_MAX],
      ["ENTRY_NOTES_MAX", ENTRY_NOTES_MAX, V1.V1_ENTRY_NOTES_MAX],
      ["COMMENT_MAX", COMMENT_MAX, V1.V1_COMMENT_MAX],
      ["SUMMARY_MAX", SUMMARY_MAX, V1.V1_SUMMARY_MAX],
      ["MAX_ENTRIES", MAX_ENTRIES, V1.V1_MAX_ENTRIES],
      ["MAX_PARTICIPANTS", MAX_PARTICIPANTS, V1.V1_MAX_PARTICIPANTS],
      ["MAX_REVISIONS", MAX_REVISIONS, V1.V1_MAX_REVISIONS],
      ["CONSENSUS_MAX", CONSENSUS_MAX, V1.V1_CONSENSUS_MAX],
    ];
    for (const [name, live, v1] of pairs) expect(live, `${name} is past v1: bump the format version`).toBeLessThanOrEqual(v1);
    expect(CONSENSUS_MIN, "CONSENSUS_MIN is below v1: bump the format version").toBeGreaterThanOrEqual(V1.V1_CONSENSUS_MIN);
    // v2 (#47): the critique note.
    expect(NOTE_MAX, "NOTE_MAX is past v2: bump the format version").toBeLessThanOrEqual(V1.V2_NOTE_MAX);
  });

  it("every live descriptor key is a v1 key, and the sections are v1's", () => {
    for (const key of DESCRIPTOR_KEYS) expect(V1.V1_DESCRIPTOR_KEYS, `descriptor ${key} is new: bump the format version`).toContain(key);
    expect(SECTION_MAX).toEqual(V1.V1_SECTION_MAX);
  });

  it("the v1 literals are the values the format shipped with", () => {
    expect([V1.V1_USERNAME_MAX, V1.V1_ROOM_TITLE_MAX, V1.V1_ENTRY_LABEL_MAX, V1.V1_ENTRY_NOTES_MAX, V1.V1_COMMENT_MAX, V1.V1_SUMMARY_MAX]).toEqual([20, 60, 60, 200, 1000, 500]);
    expect([V1.V1_MAX_ENTRIES, V1.V1_MAX_PARTICIPANTS, V1.V1_MAX_REVISIONS, V1.V1_CONSENSUS_MIN, V1.V1_CONSENSUS_MAX]).toEqual([20, 12, 20, 13, 50]);
    expect(V1.V1_DESCRIPTOR_KEYS).toHaveLength(25);
  });
});

describe("the v1 contract's literals are pinned (PR #37 round 2)", () => {
  // Each of these decides whether another clone accepts a file. Changing one is a format change.
  it("the descriptor keys, section points and per-file caps", () => {
    expect(V1.V1_DESCRIPTOR_KEYS).toEqual([
      "bready", "caramel", "roasty", "citrusHop", "tropicalHop", "piney", "floral", "bananaClove", "stoneFruit",
      "crisp", "rich", "lively", "flat", "boozy", "butterPopcorn", "cannedCorn", "unripeApple", "staleCardboard",
      "bandAid", "nailPolish", "skunk", "unwantedSour", "harshBitter", "watery", "cloying",
    ]);
    expect(V1.V1_SECTION_MAX).toEqual({ aroma: 12, appearance: 3, flavor: 20, mouthfeel: 5, overall: 10 });
    expect([V1.MAX_SESSIONS, V1.MAX_TOTAL_SHEETS, V1.MAX_TOTAL_REVISIONS, V1.STYLE_NAME_MAX, V1.HISTORY_FILE_MAX_BYTES]).toEqual([
      200, 2000, 10_000, 100, 3 * 1024 * 1024,
    ]);
  });

  it("v2's own literals (#47): the note cap and the per-file critique cap", () => {
    expect([V1.V2_NOTE_MAX, V1.MAX_TOTAL_CRITIQUES]).toEqual([1000, 10_000]);
    expect(V1.HISTORY_FORMAT_VERSION).toBe(2);
  });
});
