import { createHash } from "node:crypto";
import { ContentStore, readContentFile } from "./content-store";

export function refreshStaleContent(store: ContentStore, opts?: { maxSources?: number }): number {
  const stale = store.listStaleSources();
  let refreshed = 0;
  for (const s of stale.slice(0, opts?.maxSources ?? 50)) {
    try {
      const bytes = readContentFile(s.path);
      const h = createHash("sha256").update(bytes).digest("hex");
      if (h !== s.hash) {
        store.indexContent({ path: s.path, source: s.source });
        refreshed++;
      }
    } catch {
      /* file gone/unreadable → leave stale chunks, skip */
    }
  }
  return refreshed;
}
