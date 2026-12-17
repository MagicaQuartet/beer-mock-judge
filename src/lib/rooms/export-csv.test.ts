import { describe, expect, it } from "vitest";
import { content, fileCritique, fileEntry, fileSession, fileSheet, historyFile } from "@/test/history-file";
import { csvCell, CSV_HEADER, historyCsv } from "./export-csv";

// The CSV export (#36): BOM, formula neutralising, one row per visible sheet
// with exactly the header's columns.

/** A small RFC 4180 parser (quoted cells, doubled quotes, CRLF rows). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += ch;
  }
  return rows;
}

describe("csvCell", () => {
  it.each([
    ["=HYPERLINK(\"x\")", "\"'=HYPERLINK(\"\"x\"\")\""],
    ["=1+1", "'=1+1"],
    ["+1", "'+1"],
    ["-1", "'-1"],
    ["@SUM(A1)", "'@SUM(A1)"],
    ["\tTAB", "'\tTAB"],
    ["\rCR", "\"'\rCR\""],
    ["plain", "plain"],
    ["a,b", '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ["줄\n바꿈", '"줄\n바꿈"'],
  ])("%j → %j", (input, output) => {
    expect(csvCell(input)).toBe(output);
  });

  it("numbers and null", () => {
    expect([csvCell(34), csvCell(null), csvCell(0)]).toEqual(["34", "", "0"]);
  });
});

describe("historyCsv", () => {
  const file = historyFile([
    fileSession("r1", {
      title: "=cmd|' /C calc'!A0",
      closedAt: "2026-10-03T15:30:00.000Z",
      entries: [
        fileEntry(
          1,
          [
            // Revision 1 (blind) is 30, revision 2 is 34, the sheet now 36: the blind column reads revision 1.
            { ...fileSheet("me", true, { totals: [30, 34] }), content: content({ flavorScore: 16, total: 36, descriptors: ["bready"], aromaComment: "몰트,\n\"달콤\"" }) },
            fileSheet("other", false),
          ],
          { label: "@출품", consensus: { score: 35, summary: "-요약" }, place: 1 },
        ),
      ],
    }),
  ]);

  it("starts with a UTF-8 BOM and has the header, then one row per sheet", () => {
    const csv = historyCsv(file);
    expect(csv.startsWith("﻿")).toBe(true);
    const rows = parseCsv(csv.slice(1));
    expect(rows[0]).toEqual([...CSV_HEADER]);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toHaveLength(CSV_HEADER.length);
  });

  it("fills each column from the file, formula-like cells prefixed", () => {
    const [header, mine, theirs] = parseCsv(historyCsv(file).slice(1));
    const byName = (row: string[]) => Object.fromEntries(header.map((h, i) => [h, row[i]]));
    expect(byName(mine)).toEqual({
      "방 이름": "'=cmd|' /C calc'!A0",
      "방 상태": "완료",
      종료일: "2026-10-04 00:30",
      "출품 번호": "1",
      "출품 이름": "'@출품",
      "스타일 번호": "21A",
      "스타일 이름": "American IPA",
      작성자: "me",
      "내 채점표": "Y",
      "제출 시각": "2026-10-01 09:00",
      "블라인드 합계": "30",
      "현재 합계": "36",
      향: "8",
      외관: "2",
      맛: "16",
      "입안 느낌": "3",
      "전체 인상": "7",
      특징: "갓 구운 빵·크래커",
      "향 코멘트": '몰트,\n"달콤"',
      "외관 코멘트": "",
      "맛 코멘트": "",
      "입안 느낌 코멘트": "",
      "전체 인상 코멘트": "",
      "합의 점수": "35",
      "합의 요약": "'-요약",
      순위: "1",
    });
    expect(byName(theirs)).toMatchObject({ 작성자: "other", "내 채점표": "N", "현재 합계": "34" });
  });

  it("leaves critiques out (#47): no critique text or author, and no extra cell or row", () => {
    const critiqued = historyFile([
      {
        ...file.sessions[0],
        critiquesAsOf: "2026-10-05T00:00:00.000Z",
        entries: file.sessions[0].entries.map((e) => ({
          ...e,
          sheets: e.sheets.map((sh) => ({
            ...sh,
            critiques: [fileCritique("critic", false, { notes: { general: "CSV-CRITIQUE-NOTE", aroma: "CSV-CRITIQUE-AROMA" } })],
          })),
        })),
      },
    ]);
    const csv = historyCsv(critiqued);
    expect(csv).not.toContain("CSV-CRITIQUE");
    expect(csv).not.toContain("critic");
    // Exactly the rows and cells of the same file without critiques.
    expect(parseCsv(csv.slice(1))).toEqual(parseCsv(historyCsv(file).slice(1)));
  });

  it("an entry with no visible sheet has no row; an empty history is just the header", () => {
    const empty = historyCsv(historyFile([fileSession("r1", { entries: [fileEntry(1, [])] })]));
    expect(parseCsv(empty.slice(1))).toEqual([[...CSV_HEADER]]);
  });
});
