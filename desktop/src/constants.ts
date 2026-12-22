// Fixed values of the desktop shell (#81). Electron-free, so the unit tests
// and the smoke drivers can import them.

/** The ASCII folder name under the OS's per-user data folder (§5). */
export const APP_FOLDER = "BeerMockJudge";

/** The database file inside `data/`. */
export const DATABASE_FILE = "beer-mock-judge.db";

/** The server's SQLite temporary folder inside `data/` (`SQLITE_TMPDIR`). */
export const SQLITE_TEMP_FOLDER = "sqlite-tmp";

/** Chromium's session data inside the app folder (Electron's `sessionData`; paths.ts `sessionData`). */
export const SESSION_DATA_FOLDER = "session-data";

/** The settings file inside the app folder (port; #82 adds the interface and fingerprint). */
export const SETTINGS_FILE = "settings.json";

/** Rotated log of the server's (redacted) output and the shell's own events. */
export const LOG_FILE = "main.log";

/**
 * The standalone entry's ready line starts with this, then one space and a
 * JSON object (README "Readiness"). The entry's own constant is
 * `READY_PREFIX` in `src/lib/standalone/entry.ts`, without the space; a unit
 * test ties the two.
 */
export const READY_LINE_PREFIX = "BJCP_SERVER_READY ";

/**
 * Once the ready line is out, SIGKILL no sooner than this after asking for a
 * stop, or after a ready line that came after asking (README "Stopping",
 * "Timing"). Before the ready line no timer is armed.
 */
export const KILL_AFTER_MS = 15_000;

/** The splash adds "데이터를 정리하는 중일 수 있습니다" after this (§5). */
export const SLOW_START_HINT_MS = 20_000;

/**
 * A start or a stop still waiting after this offers "계속 기다리기 / 종료"
 * (§5). Nothing is ever killed automatically before the ready line.
 */
export const SLOW_PROMPT_MS = 180_000;

/**
 * `PORT` is a fixed default in this range, persisted in settings (D4): above
 * the IANA registered ports most servers use and below every OS's ephemeral
 * range (macOS and Windows start at 49152, Linux at 32768), so the OS never
 * hands it to another program's outgoing connection.
 */
export const PORT_MIN = 10000;
export const PORT_MAX = 32767;

/** On exit 23, the next ports tried, the first one included (D4). */
export const PORT_TRIES = 10;
