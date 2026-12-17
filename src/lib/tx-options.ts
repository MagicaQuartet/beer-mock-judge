/**
 * Options for every interactive write transaction in the room and sheet
 * actions. The app's SQLite client has one pooled connection
 * (withSqliteConnectionLimit), shared with every page read, so a transaction
 * queues behind them. A visible write bumps Room.version, every open room and
 * sheet page then refreshes at about the same moment, and Prisma's default
 * maxWait of 2 s can run out while those reads hold the connection (the #26
 * round-2 review measured about 1.5 s with 1000-char comments and 6
 * revisions). 10 s rides that out. The same 10 s bounds the transaction itself
 * (default 5 s), which is a handful of small writes. A timeout is still a busy
 * error (isBusyRetryable), which the actions report as a retryable form error.
 *
 * Its own module (re-exported by src/lib/db.ts) so lib functions that take an
 * injected handle, such as deleteUserAccount, can use it without creating the
 * app's client.
 */
export const WRITE_TX_OPTIONS = { maxWait: 10_000, timeout: 10_000 } as const;
