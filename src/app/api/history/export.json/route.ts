import { historyDownload } from "@/lib/rooms/export-response";

// One page of the re-importable history file (#36; paged in PR #37 with
// ?before=<cursor>). GET only, so no Origin check is needed
// (auth/sessions-and-login.md "CSRF"); see src/lib/rooms/export-response.ts.
export async function GET(request: Request): Promise<Response> {
  return historyDownload(request, "json");
}
