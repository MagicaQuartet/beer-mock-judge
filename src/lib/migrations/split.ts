// Splits a SQLite script (a `migration.sql`) into the statements SQLite
// itself would run one by one. Prisma's raw APIs run only the first statement
// of a multi-statement string and silently drop the rest, so the runtime
// migrator (./runner.ts) and the test harness (src/test/sqlite.ts) must split.
//
// This is a port of SQLite's own sqlite3_complete() state machine
// (src/complete.c), which decides where a statement ends. It knows about:
// - '…' strings, "…" and `…` identifiers, […] identifiers (a doubled quote is
//   just two quoted tokens in a row, so '' escapes need no special case);
// - -- line comments and /* */ block comments;
// - CREATE [TEMP|TEMPORARY] TRIGGER … BEGIN …; …; END; bodies, whose inner
//   semicolons don't end the statement.
// A `;` inside any of those never splits.
//
// Each statement is returned verbatim from its first token to (not including)
// its closing `;`, trailing whitespace trimmed. Comments inside a statement
// are kept, because SQLite stores a CREATE statement's text in sqlite_master
// as written; leading comments and comment-only "statements" are dropped.
// Text after the last `;` that holds a token is returned as a last statement,
// as SQLite would run it.

// Token classes, as in complete.c.
const SEMI = 0;
const WS = 1;
const OTHER = 2;
const EXPLAIN = 3;
const CREATE = 4;
const TEMP = 5;
const TRIGGER = 6;
const END = 7;

// States: 0 INVALID (nothing seen yet), 1 START (between statements),
// 2 NORMAL, 3 EXPLAIN, 4 CREATE, 5 TRIGGER (inside a trigger body),
// 6 SEMI (a `;` inside a trigger), 7 END (`;END` seen inside a trigger).
// Rows are states, columns are token classes: SEMI WS OTHER EXPLAIN CREATE TEMP TRIGGER END.
const TRANSITIONS: readonly (readonly number[])[] = [
  /* 0 INVALID */ [1, 0, 2, 3, 4, 2, 2, 2],
  /* 1 START   */ [1, 1, 2, 3, 4, 2, 2, 2],
  /* 2 NORMAL  */ [1, 2, 2, 2, 2, 2, 2, 2],
  /* 3 EXPLAIN */ [1, 3, 3, 2, 4, 2, 2, 2],
  /* 4 CREATE  */ [1, 4, 2, 2, 2, 4, 5, 2],
  /* 5 TRIGGER */ [6, 5, 5, 5, 5, 5, 5, 5],
  /* 6 SEMI    */ [6, 6, 5, 5, 5, 5, 5, 7],
  /* 7 END     */ [1, 7, 5, 5, 5, 5, 5, 5],
];

/** SQLite's IdChar: ASCII letters, digits, `_`, `$`, and any non-ASCII character. */
function isIdChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code === 0x24 ||
    code >= 0x80
  );
}

function keywordClass(word: string): number {
  switch (word.toLowerCase()) {
    case "create":
      return CREATE;
    case "temp":
    case "temporary":
      return TEMP;
    case "trigger":
      return TRIGGER;
    case "end":
      return END;
    case "explain":
      return EXPLAIN;
    default:
      return OTHER;
  }
}

/** Splits a SQLite script into statements; see the file comment. Throws on an unterminated quote. */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let state = 0;
  // Where the current statement's first token starts, or -1 before it.
  let start = -1;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    let token: number;
    let next = i + 1;
    if (c === ";") {
      token = SEMI;
    } else if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f") {
      token = WS;
    } else if (c === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      // SQLite's tokenizer treats an unterminated block comment as running to the end.
      next = close === -1 ? sql.length : close + 2;
      token = WS;
    } else if (c === "-" && sql[i + 1] === "-") {
      const newline = sql.indexOf("\n", i + 2);
      next = newline === -1 ? sql.length : newline;
      token = WS;
    } else if (c === "[" || c === "`" || c === '"' || c === "'") {
      const closer = c === "[" ? "]" : c;
      const close = sql.indexOf(closer, i + 1);
      if (close === -1) throw new Error(`SQL ends inside a ${c}…${closer} quote: ${sql.slice(i, i + 40)}`);
      next = close + 1;
      token = OTHER;
    } else if (isIdChar(sql.charCodeAt(i))) {
      while (next < sql.length && isIdChar(sql.charCodeAt(next))) next++;
      token = keywordClass(sql.slice(i, next));
    } else {
      token = OTHER;
    }

    const nextState = TRANSITIONS[state][token];
    if (token !== WS && token !== SEMI && start === -1) start = i;
    if (token === SEMI && nextState === 1) {
      // A statement ends here, unless nothing but whitespace and comments came before it.
      if (start !== -1) statements.push(sql.slice(start, i).trimEnd());
      start = -1;
    }
    state = nextState;
    i = next;
  }
  if (start !== -1) statements.push(sql.slice(start).trimEnd());
  return statements;
}
