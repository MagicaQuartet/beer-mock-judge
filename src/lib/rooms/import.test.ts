import { describe, expect, it, vi } from "vitest";
import { asV1, at, fileCritique, fileSession, fileSheet, fileEntry, historyFile } from "@/test/history-file";
import { HISTORY_FORMAT_VERSION, historyExportSchema, historyExportV1Schema } from "./export-format";
import {
  CRITIQUES_AS_OF_MAX_AHEAD_MS,
  fromV1,
  HISTORY_READERS,
  importNotice,
  parseHistoryFile,
  refreshesCritiques,
  type HistoryReader,
} from "./import";

// The version dispatch (PR #37 round 2): a new version adds a reader and
// keeps the old ones, so files from older clones still import. #47 added v2.

const BAD_VERSION = "지원하지 않는 버전의 기록 파일입니다. 이 앱보다 새로운 버전에서 내보낸 파일이라면 앱을 업데이트한 뒤 다시 가져와 주세요.";

describe("the format version (PR #37 round 3; 2 since #47)", () => {
  // Bumping it needs a new schema and reader: each schema is pinned to its
  // own version, so the exporter's self-check would refuse every file.
  it("is 2, every version up to it has a reader, and each schema reads its own version only", () => {
    expect(HISTORY_FORMAT_VERSION).toBe(2);
    expect(Object.keys(HISTORY_READERS).map(Number).sort()).toEqual([1, 2]);
    expect(historyExportSchema.safeParse(historyFile([])).success).toBe(true);
    expect(historyExportSchema.safeParse({ ...historyFile([]), version: 1 }).success).toBe(false);
    expect(historyExportV1Schema.safeParse(asV1(historyFile([]))).success).toBe(true);
    expect(historyExportV1Schema.safeParse({ ...asV1(historyFile([])), version: 2 }).success).toBe(false);
  });
});

describe("parseHistoryFile: version dispatch", () => {
  const v2 = historyFile([
    fileSession("r1", {
      critiquesAsOf: at(500),
      entries: [fileEntry(1, [fileSheet("me", true, { critiques: [fileCritique("other")] }), fileSheet("other", false)])],
    }),
  ]);
  const v1 = asV1(historyFile([fileSession("r1")]));

  it("reads version 2 with its critiques", () => {
    const parsed = parseHistoryFile(JSON.stringify(v2));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.sessions[0].critiquesAsOf).toBe(at(500));
    expect(parsed.data.sessions[0].entries[0].sheets[0].critiques.map((c) => c.author)).toEqual(["other"]);
  });

  it("reads version 1 with the v1 reader, onto the latest shape with no critiques", () => {
    const parsed = parseHistoryFile(JSON.stringify(v1));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.version).toBe(2);
    expect(parsed.data.sessions.map((s) => [s.sourceRoomId, s.critiquesAsOf])).toEqual([["r1", null]]);
    expect(parsed.data.sessions[0].entries[0].sheets.map((s) => s.critiques)).toEqual([[], []]);
    // The mapped file is a valid latest-version file.
    expect(historyExportSchema.safeParse(parsed.data).error).toBeUndefined();
  });

  it("the v1 reader refuses a v1 file carrying v2 fields (its objects are strict)", () => {
    const smuggled = { ...v1, sessions: [{ ...v1.sessions[0], critiquesAsOf: at(500) }] };
    expect(parseHistoryFile(JSON.stringify(smuggled))).toEqual({ ok: false, error: "파일 내용이 올바르지 않습니다." });
  });

  it("fromV1 maps every session and sheet, and nothing else", () => {
    const parsed = historyExportV1Schema.parse(v1);
    const mapped = fromV1(parsed);
    expect(mapped).toEqual({
      ...parsed,
      version: 2,
      sessions: parsed.sessions.map((s) => ({
        ...s,
        critiquesAsOf: null,
        entries: s.entries.map((e) => ({ ...e, sheets: e.sheets.map((sh) => ({ ...sh, critiques: [] })) })),
      })),
    });
  });

  it("refuses a version it has no reader for, saying the app may need updating", () => {
    expect(parseHistoryFile(JSON.stringify({ ...historyFile([]), version: 3 }))).toEqual({ ok: false, error: BAD_VERSION });
    for (const version of ["1", "2", 0, 1.5, null, "constructor", "__proto__"]) {
      expect(parseHistoryFile(JSON.stringify({ ...historyFile([]), version }))).toEqual({ ok: false, error: BAD_VERSION });
    }
  });

  it("with a v3 reader added, v1 and v2 files still go to their own readers and v3 files to v3", () => {
    const fakeV3: HistoryReader = vi.fn((raw: unknown) => {
      const { sessions } = raw as { sessions: { id: string }[] };
      return HISTORY_READERS[2]({ ...historyFile([]), sessions: sessions.map((s) => fileSession(s.id)) });
    });
    const readers = { ...HISTORY_READERS, 3: fakeV3 };
    const fromOne = parseHistoryFile(JSON.stringify(v1), readers);
    expect(fromOne.ok && fromOne.data.sessions.map((s) => s.sourceRoomId)).toEqual(["r1"]);
    const fromTwo = parseHistoryFile(JSON.stringify(v2), readers);
    expect(fromTwo.ok && fromTwo.data.sessions.map((s) => s.sourceRoomId)).toEqual(["r1"]);
    expect(fakeV3).not.toHaveBeenCalled();
    const fromThree = parseHistoryFile(JSON.stringify({ format: "bjcp-history", version: 3, sessions: [{ id: "v3room" }] }), readers);
    expect(fromThree.ok && fromThree.data.sessions.map((s) => s.sourceRoomId)).toEqual(["v3room"]);
    expect(fakeV3).toHaveBeenCalledTimes(1);
  });
});

describe("parseHistoryFile: no critiquesAsOf more than a day after this server's clock (PR #49)", () => {
  const CLOCK_AHEAD = "파일에 적힌 첨삭 시각이 이 서버의 시각보다 하루 넘게 앞서 있습니다. 방이 있던 서버나 이 서버의 시계가 맞는지 확인해 주세요.";
  const DAY = 24 * 60 * 60 * 1000;
  const now = new Date(Date.UTC(2026, 11, 8, 12));
  const iso = (ms: number) => new Date(ms).toISOString();
  /** One CLOSED session per stamp, the file's exportedAt as given. */
  const stamped = (stamps: (string | null)[], exportedAt = at(1000)) =>
    JSON.stringify(historyFile(stamps.map((s, i) => fileSession(`r${i}`, { critiquesAsOf: s })), { exportedAt }));

  it("accepts a stamp exactly a day ahead, and refuses one a millisecond later with its own message", () => {
    expect(CRITIQUES_AS_OF_MAX_AHEAD_MS).toBe(DAY);
    const atBound = parseHistoryFile(stamped([iso(now.getTime() + DAY)]), HISTORY_READERS, now);
    expect(atBound.ok && atBound.data.sessions[0].critiquesAsOf).toBe(iso(now.getTime() + DAY));
    expect(parseHistoryFile(stamped([iso(now.getTime() + DAY + 1)]), HISTORY_READERS, now)).toEqual({ ok: false, error: CLOCK_AHEAD });
  });

  it("checks every session, not only the first", () => {
    expect(parseHistoryFile(stamped([at(500), null, iso(now.getTime() + DAY + 1)]), HISTORY_READERS, now)).toEqual({
      ok: false,
      error: CLOCK_AHEAD,
    });
  });

  it("is this server's clock, not the file's: an exportedAt as far ahead doesn't let the stamp through", () => {
    const ahead = iso(now.getTime() + 2 * DAY);
    expect(parseHistoryFile(stamped([ahead], ahead), HISTORY_READERS, now)).toEqual({ ok: false, error: CLOCK_AHEAD });
    // And the file's own exportedAt is no bound either (a re-export keeps the source's stamp).
    expect(parseHistoryFile(stamped([iso(now.getTime() + DAY)], at(0)), HISTORY_READERS, now).ok).toBe(true);
  });

  it("past and null stamps, and v1 files, pass", () => {
    expect(parseHistoryFile(stamped([at(0), null]), HISTORY_READERS, now).ok).toBe(true);
    expect(parseHistoryFile(JSON.stringify(asV1(historyFile([fileSession("r1")]))), HISTORY_READERS, now).ok).toBe(true);
  });

  it("defaults to the real clock", () => {
    expect(parseHistoryFile(stamped([iso(Date.now() + DAY + 60_000)]))).toEqual({ ok: false, error: CLOCK_AHEAD });
    expect(parseHistoryFile(stamped([iso(Date.now())])).ok).toBe(true);
  });
});

describe("refreshesCritiques (#47 D4): each condition on its false side", () => {
  type Status = "CLOSED" | "TERMINATED";
  const CLOSED: Status = "CLOSED";
  const stored = (critiquesAsOf: string | null, status: Status = CLOSED) => ({ status, critiquesAsOf: critiquesAsOf ? new Date(critiquesAsOf) : null });
  const incoming = (critiquesAsOf: string | null, status: Status = CLOSED) => ({ status, critiquesAsOf });

  it("refreshes when the incoming copy is newer, or the stored one has none", () => {
    expect(refreshesCritiques(stored(at(10)), incoming(at(11)))).toBe(true);
    expect(refreshesCritiques(stored(null), incoming(at(11)))).toBe(true);
  });

  it("not when equal or older", () => {
    expect(refreshesCritiques(stored(at(10)), incoming(at(10)))).toBe(false);
    expect(refreshesCritiques(stored(at(10)), incoming(at(9)))).toBe(false);
  });

  it("not when the incoming copy has no critiquesAsOf", () => {
    expect(refreshesCritiques(stored(null), incoming(null))).toBe(false);
    expect(refreshesCritiques(stored(at(10)), incoming(null))).toBe(false);
  });

  it("not unless both copies are CLOSED", () => {
    expect(refreshesCritiques(stored(null, "TERMINATED"), incoming(at(11)))).toBe(false);
    expect(refreshesCritiques(stored(null), incoming(at(11), "TERMINATED"))).toBe(false);
  });
});

describe("importNotice", () => {
  it("names refreshed and live sessions only when there are any", () => {
    expect(importNotice({ created: 2, skipped: 1, live: 0, refreshed: 0 })).toBe("2개 세션을 가져왔습니다(1개는 이미 있음).");
    expect(importNotice({ created: 0, skipped: 0, live: 0, refreshed: 3 })).toBe(
      "0개 세션을 가져왔습니다(0개는 이미 있음, 3개는 첨삭만 새로 반영함).",
    );
    expect(importNotice({ created: 1, skipped: 2, live: 1, refreshed: 1 })).toBe(
      "1개 세션을 가져왔습니다(2개는 이미 있음, 1개는 첨삭만 새로 반영함, 1개는 이 서버에 있는 방이라 건너뜀).",
    );
  });
});
