import type { Db } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { selectPlacementLabels } from "@spider/herdr/sessions/launcher";
import type { LocalExactHc } from "../launcher";

const kind = "herdr-placement";

export function rememberHerdrPlacement(db: Db, sessionId: string, labels: unknown): void {
  const placement = selectPlacementLabels(sessionId, [{labels}]);
  if (!Object.keys(placement).length) return;
  try { db.transaction(() => writeLocal(db, kind, sessionId, placement))(); }
  catch { /* A successful launch must not become an uncertain launch on a cache failure. */ }
}

function savedPlacement(db: Db, sessionId: string): Record<string, string> {
  try {
    const saved = readLocal<unknown>(db, kind, sessionId);
    return selectPlacementLabels(sessionId, [{labels:{...(saved && typeof saved === "object" ? saved : {}), "spider.kind":"session", "spider.session":sessionId}}]);
  } catch { return {}; }
}

export function withDurablePlacement(hc: LocalExactHc, db: Db, afterLaunch?: (request: Parameters<LocalExactHc["run"]>[0], result: {terminal: string}) => Promise<void>): LocalExactHc {
  return {
    ...hc,
    placementFallback(sessionId) { return savedPlacement(db, sessionId); },
    async placementLabels(sessionId, signal) {
      let found: Readonly<Record<string, string>> = {};
      try { found = await hc.placementLabels?.(sessionId, signal) ?? {}; } catch { /* Use the last saved placement. */ }
      return Object.keys(found).length ? found : savedPlacement(db, sessionId);
    },
    async run(request, observer) {
      const result = await hc.run(request, observer);
      rememberHerdrPlacement(db, request.sessionId, request.terminal?.labels);
      try { await afterLaunch?.(request, result); }
      catch { process.stderr.write("Roaming could not inspect restored terminals for cleanup.\n"); }
      return result;
    },
  };
}
