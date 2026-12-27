import { withAdmission } from "./maintenance";
import { readAdmission } from "./deploy-admission";
import { scrubSecrets, scrubToolText } from "@spider/db-core";

type Parked = { stop(): Promise<void>; failed: Promise<never> };
function parked(): Parked {
  const timer = setInterval(() => {}, 2 ** 30);
  return { failed: new Promise<never>(() => {}), async stop() { clearInterval(timer); } };
}

// Limit untrusted fields before scrubbing. Flatten and truncate only afterwards: some credentials span lines.
export function serviceFailure(error: unknown): string {
  const clean = (value: unknown) => typeof value === "string" || typeof value === "number"
    ? scrubToolText(scrubSecrets(String(value).slice(0, 4096)).text).text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
        // The scrubber keeps short bearer values, which are often plain words.
        .replace(/\b(bearer)\s+\S+/gi, "$1 [REDACTED]").slice(0, 300) : "";
  const seen = new Set<unknown>(), details: string[] = [];
  for (let current = error; current && typeof current === "object" && !seen.has(current) && details.length < 4;) {
    seen.add(current);
    const value = current as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown; hold?: { code?: unknown } };
    const name = clean(value.name) || "Error", message = clean(value.message) || "Details unavailable";
    const code = clean(value.code ?? value.hold?.code);
    details.push(`${name}: ${message}${code ? ` [${code}]` : ""}`);
    current = value.cause;
  }
  return details.length ? details.join("; caused by ") : "Error: Details unavailable";
}

/** A denied launch remains parked until the service manager stops this process. */
export async function startServiceOrPark<T extends { stop(): Promise<void> }>(root: string, start: () => Promise<T>, log: (text: string) => void = text => { process.stderr.write(text); }): Promise<T | Parked> {
  const result = await withAdmission(root, async () => {
    const state = await readAdmission(root);
    if (state.state !== "valid") throw new Error("Admission state unavailable", { cause: state.cause });
    return state.mode === "normal" ? start() : null;
  });
  if (!result.admitted || result.value === null) {
    log(`Service parked during ${result.admitted ? "deploy" : "maintenance"} until stopped.\n`);
    return parked();
  }
  return result.value;
}
export function startMaintenanceHub(root: string, start: () => Promise<{ stop(): Promise<void> }>, log?: (text: string) => void): Promise<{ stop(): Promise<void> }> {
  return startServiceOrPark(root, start, log);
}
