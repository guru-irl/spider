import { watch } from "node:fs";
import { basename, dirname } from "node:path";

/** A notice is only a prompt to read committed state on the supervisor connection. */
export function watchSupervisorCatalog(databaseFile: string, listener: () => void): () => void {
  const directory = dirname(databaseFile), names = [basename(databaseFile), `${basename(databaseFile)}-wal`];
  // On macOS a file watch can close a descriptor to the DB and drop this process's SQLite locks.
  let closed = false, directoryWatcher: ReturnType<typeof watch> | undefined;
  try {
    const watcher = watch(directory, { persistent: false }, (_event, file) => {
      if (closed) return;
      const name = file?.toString();
      if (!name || names.includes(name)) listener();
    });
    directoryWatcher = watcher;
    watcher.on("error", () => {
      if (directoryWatcher === watcher) { directoryWatcher = undefined; watcher.close(); }
      if (!closed) listener();
    });
  } catch { /* The periodic sweep still reconciles if file notifications are unavailable. */ }
  // The watcher can register at the next poll on macOS, after a commit that
  // would otherwise never notify us. Re-read once after giving it that turn.
  const recheck = directoryWatcher && setImmediate(() => { if (!closed && directoryWatcher) listener(); });
  return () => {
    if (closed) return;
    closed = true;
    clearImmediate(recheck);
    directoryWatcher?.close();
  };
}
