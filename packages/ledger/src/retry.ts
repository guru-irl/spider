/** Errors that indicate a caller should refresh its snapshot and retry. */
export function isRetryableLedgerError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (typeof code === "string" && /^(SQLITE_BUSY|SQLITE_LOCKED)(?:_|$)/.test(code)) return true;
  if (!(error instanceof Error)) return false;
  return error.message === "Work revision changed" || error.message === "database is locked" ||
    error.message === "database table is locked" || error.message.startsWith("database table is locked: ");
}
