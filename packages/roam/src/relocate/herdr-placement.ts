import type { Db } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { selectPlacementLabels } from "@spider/herdr/sessions/launcher";
import type { LocalExactHc } from "../launcher";

const kind = "herdr-placement";

export function rememberHerdrPlacement(db: Db, sessionId: string, labels: unknown, observed?: boolean): void {
  const placement = selectPlacementLabels(sessionId, [{labels}]);
  if (!Object.keys(placement).length) return;
  try { db.transaction(() => {
    const saved = readLocal<{ observed?: boolean }>(db, kind, sessionId);
    const trusted = observed ?? Boolean(saved?.observed);
    if (JSON.stringify(savedPlacement(db, sessionId)) !== JSON.stringify(placement) || Boolean(saved?.observed) !== trusted)
      writeLocal(db, kind, sessionId, { ...placement, ...(trusted ? { observed: true } : {}) });
  })(); }
  catch { /* A successful launch must not become an uncertain launch on a cache failure. */ }
}

function savedPlacement(db: Db, sessionId: string): Record<string, string> {
  try {
    const saved = readLocal<unknown>(db, kind, sessionId);
    return selectPlacementLabels(sessionId, [{labels:{...(saved && typeof saved === "object" ? saved : {}), "spider.kind":"session", "spider.session":sessionId}}]);
  } catch { return {}; }
}

export function withDurablePlacement(hc: LocalExactHc, db: Db): LocalExactHc {
  return {
    ...hc,
    placementFallback(sessionId) { return savedPlacement(db, sessionId); },
    async placementLabels(sessionId, signal) {
      // A verified live owner is newer evidence than an unrelated retained terminal.
      try {
        if (readLocal<{ observed?: boolean }>(db, kind, sessionId)?.observed) {
          const saved = savedPlacement(db, sessionId);
          if (Object.keys(saved).length) return saved;
        }
      } catch { /* Continue with the live lookup. */ }
      let found: Readonly<Record<string, string>> = {};
      try { found = await hc.placementLabels?.(sessionId, signal) ?? {}; } catch { /* Use the last saved placement. */ }
      return Object.keys(found).length ? found : savedPlacement(db, sessionId);
    },
    async run(request, observer) {
      const result = await hc.run(request, observer);
      rememberHerdrPlacement(db, request.sessionId, request.terminal?.labels);
      return result;
    },
  };
}
