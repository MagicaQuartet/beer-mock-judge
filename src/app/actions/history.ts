"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth/require-user";
import { db, WRITE_TX_OPTIONS } from "@/lib/db";
import { BUSY_RETRY_ACTION_MESSAGE, isBusyRetryable, isUniqueViolation } from "@/lib/prisma-errors";
import { HISTORY_FILE_MAX_BYTES } from "@/lib/rooms/history-limits";
import {
  IMPORT_MESSAGES,
  ImportError,
  importNotice,
  parseHistoryFile,
  storeHistoryImport,
  type ImportResult,
  type ImportState,
} from "@/lib/rooms/import";

/**
 * Import a history file (#36) into the session user's archive. The file is
 * size-checked before it is read, parsed strictly (src/lib/rooms/import.ts),
 * and stored in ONE transaction: all of its new sessions and critique
 * refreshes (#47), or nothing.
 * The importer is always the session user; nothing in the file names one.
 */
export async function importHistory(_prev: ImportState, formData: FormData): Promise<ImportState> {
  const user = await requireUser("/history");
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: IMPORT_MESSAGES.noFile };
  if (file.size > HISTORY_FILE_MAX_BYTES) return { error: IMPORT_MESSAGES.tooLarge };

  const parsed = parseHistoryFile(await file.text());
  if (!parsed.ok) return { error: parsed.error };

  let result: ImportResult;
  try {
    result = await db.$transaction((tx) => storeHistoryImport(tx, user.id, parsed.data), WRITE_TX_OPTIONS);
  } catch (err) {
    if (err instanceof ImportError) return { error: err.message };
    // Another import of the same session committed first: everything rolled back.
    if (isUniqueViolation(err)) return { error: IMPORT_MESSAGES.conflict };
    // The file input doesn't survive the form reset, so no "your input is kept".
    if (isBusyRetryable(err)) return { error: BUSY_RETRY_ACTION_MESSAGE };
    throw err;
  }
  // A critique refresh (#47) changes /history's counts too.
  if (result.created > 0 || result.refreshed > 0) revalidatePath("/history");
  return { notice: importNotice(result) };
}
