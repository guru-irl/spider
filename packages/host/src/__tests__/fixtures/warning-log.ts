import { paths } from "@spider/db-core";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerWarningFooter } from "../../warnings/index.js";

/** A feature fixture can provide the indicator without starting the usage worker. */
export function installFixtureWarningFooter({ sessionManager }: { sessionManager: { getSessionId(): string } }): void {
  registerWarningFooter(sessionManager, sessionManager.getSessionId(), () => true);
}

export function loggedWarnings(sessionId: string, source: string, root: string = paths.globalRoot): string[] {
  try {
    const log = readFileSync(join(root, "logs", "warnings", `${sessionId}.log`), "utf8");
    return [...log.matchAll(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2} \[(\w+)\] (.*(?:\n {2}.*)*)$/gm)]
      .filter(([, tag]) => tag === source)
      .map(([, , text]) => text.replace(/^ {2}/gm, ""));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Fixtures can reuse a session ID across tests; only return warnings written during this fixture. */
export function trackWarnings(sessionIds: string[], source: string): () => string[] {
  const offsets = sessionIds.map(id => loggedWarnings(id, source).length);
  return () => sessionIds.flatMap((id, i) => loggedWarnings(id, source).slice(offsets[i]));
}
