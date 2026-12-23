import { getCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { buildHistoryExport, exportQuery, formatExportCursor, parseExportAsOf, parseExportCursor } from "@/lib/rooms/export";
import { historyCsv } from "@/lib/rooms/export-csv";

// The two history download routes (#36): GET /api/history/export.json and
// /api/history/export.csv, each one page (`?before=<cursor>&asOf=<ms>&until=<cursor>`,
// PR #37, #47): `asOf` is the snapshot the /history/export page was built on,
// so the file holds what the page said even if a room finished in between;
// `until` is that page's last session, so the file is exactly that page, or a
// 409 if it no longer fits (a CLOSED room's critiques can grow meanwhile).
// Login-only (401: route handlers answer with a status), never cached, a
// download on success. Errors are small HTML pages with a way back, since the
// links are opened as pages (no `download` attribute, which would hide the
// message in the browser's download bar). The export is the session user's
// own; the request names no user or room, only where the page starts.
//
// GET with one possible write: getInstanceId's fallback upsert of the
// server's random id, which the migration already seeded
// (auth/sessions-and-login.md "In-app GETs must be side-effect-free":
// idempotent, not tied to any user).

const NO_STORE = { "Cache-Control": "no-store" };

const fileDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export async function historyDownload(request: Request, kind: "json" | "csv", now: Date = new Date()): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return page(401, "로그인이 필요합니다.", { href: "/login?next=%2Fhistory%2Fexport", label: "로그인" });
  const params = new URL(request.url).searchParams;
  const before = parseExportCursor(params.get("before"));
  const until = parseExportCursor(params.get("until"));
  const asOf = parseExportAsOf(params.get("asOf"));
  if (before === "invalid" || until === "invalid" || asOf === "invalid") return page(400, "내보내기 위치가 올바르지 않습니다.");
  const result = await buildHistoryExport(db, user.id, { before, until, asOf, now });
  if (!result.ok) {
    if (result.kind === "invalid") return page(500, result.error);
    if (result.kind === "changed") {
      // Back to the same page of /history/export (same cursor and snapshot), rebuilt now.
      const again = `/history/export${exportQuery(before ? formatExportCursor(before) : null, asOf)}`;
      return page(409, result.error, { href: again, label: "내보내기 화면 다시 열기" });
    }
    // One session the page can't hold: 413 when it is too big for any file,
    // 422 when it is an imported session the file schema refuses (#47 N2).
    // Either way the link skips it. The cursor is ours (validated format:
    // letters, digits, "." and "-"), so it is safe in a URL.
    return page(result.kind === "too-large" ? 413 : 422, result.error, {
      href: `/history/export${exportQuery(result.skip, asOf)}`,
      label: "이 세션을 건너뛰고 이어서 받기",
    });
  }
  const filename = `beer-mock-judge-history-${fileDate.format(now).replaceAll("-", "")}${before ? "-more" : ""}.${kind}`;
  const body = kind === "json" ? result.json : historyCsv(result.data);
  return new Response(body, {
    status: 200,
    headers: {
      ...NO_STORE,
      "Content-Type": kind === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** A minimal Korean error page. `message` is one of our fixed strings; nothing user-typed goes in. */
function page(status: number, message: string, action?: { href: string; label: string }): Response {
  const extra = action ? `<p><a href="${action.href}">${action.label}</a></p>` : "";
  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>기록 내보내기</title></head><body style="font-family: system-ui, sans-serif; max-width: 36rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.6"><p>${message}</p>${extra}<p><a href="/history/export">기록 내보내기로 돌아가기</a></p></body></html>`;
  return new Response(html, {
    status,
    headers: { ...NO_STORE, "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff" },
  });
}
