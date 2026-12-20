import { readDepartures } from "./ledger-upgrade-moves";
import { assertEvidenceBudget, checkPart, EVIDENCE_COMPACT_BUNDLE_LIMIT } from "./ledger-upgrade-inventory";
import type { ReplayPart } from "@spider/db-core/roam/upgrade-input";
import { join } from "node:path";
import { isRoamUuid } from "@spider/db-core/roam/codec";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { evidenceDigest, type Owner, type ReplayedCut } from "@spider/db-core/roam/upgrade-evidence";
import { retiredNativeCopy } from "@spider/db-core/roam/upgrade-input";
import { GENERATED_SESSION_ROW_TRIGGERS } from "@spider/db-core/roam/generated";
import type { Sha } from "@spider/db-core/roam/upgrade-contracts";
import type { InventoryBundle, Manifest, ManifestPart, UpgradePlan } from "./ledger-upgrade-contracts";

export type RetiredCopy = { machine: string; source: ManifestPart["files"][number]; target: ManifestPart["files"][number] };

/** The generation commits to all machine, configuration and route observations.
 * Each machine verifies its own configuration bytes again before writing. */
export function planIdentity(bundle: InventoryBundle): Pick<UpgradePlan, "hub" | "generation"> {
  const hubs = new Set<string>();
  const configurations = bundle.parts.map(({ content: part }) => {
    const config = part.configuration.find(entry => entry.path === join(part.sources.globalRoot, "roam", "config.json"));
    const identity = part.configuration.find(entry => entry.path === join(part.sources.globalRoot, "roam", "machine.json"));
    const facts = config?.facts as { machineId?: unknown; hubMachineId?: unknown; role?: unknown } | undefined;
    if (part.configuration.length !== 3 || !config?.sha256 || !identity?.sha256 || config.kind !== "present" ||
        identity.kind !== "present" || (identity.facts as { machineId?: unknown })?.machineId !== part.machine ||
        !facts || !isRoamUuid(facts.hubMachineId) || facts.machineId !== part.machine ||
        facts.role !== (part.machine === facts.hubMachineId ? "hub" : "box")) throw new Error("Missing confirmed hub identity");
    hubs.add(facts.hubMachineId);
    return { machine: part.machine, sources: part.configuration.map(entry => [entry.path, entry.kind, entry.sha256 ?? null]) };
  }).sort((a, b) => a.machine < b.machine ? -1 : 1);
  const [hub] = hubs;
  if (hubs.size !== 1 || !configurations.some(machine => machine.machine === hub)) throw new Error("Hub generation disagrees");
  return { hub, generation: evidenceDigest(configurations) };
}

export class UnsupportedResolutions extends Error {
  constructor() { super("LEDGER_RESOLUTIONS_UNSUPPORTED: this release requires an empty resolutions list."); }
}

export function checkedPlan(bundle: InventoryBundle, releaseDigest: Sha, limit: number, resolutions: UpgradePlan["resolutions"]): UpgradePlan {
  const formats = new Set(bundle.parts.map(part => part.content.version));
  if (formats.size !== 1 || [...formats].some(format => format !== 1 && format !== 2)) throw new Error("Mixed evidence formats");
  if (formats.has(2)) {
    assertEvidenceBudget(bundle, EVIDENCE_COMPACT_BUNDLE_LIMIT + 1);
    for (const { content } of bundle.parts) checkPart(content, bundle.cohort);
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || !Array.isArray(resolutions)) throw new Error("Invalid confirmed plan");
  if (resolutions.length !== 0) throw new UnsupportedResolutions();
  return { version: 1, bundleSha256: evidenceDigest(bundle), releaseDigest, limit, resolutions, ...planIdentity(bundle) };
}

/** Replay the strict parser's findings, never a decision deserialized from a plan. */
export function replayUpgradeEvidence(manifest: Manifest, pending: Set<string>): { facts: ReplayedCut; context: RetiredCopy[] } {
  if (!manifest.evidence) throw new Error("Missing verified inventory");
  const { bundle, plan, verdicts } = manifest.evidence;
  const formats = new Set(bundle.parts.map(part => part.content.version));
  if (formats.size !== 1 || [...formats].some(format => format !== 1 && format !== 2)) throw new Error("Mixed evidence formats");
  if (formats.has(2)) {
    assertEvidenceBudget(bundle, EVIDENCE_COMPACT_BUNDLE_LIMIT + 1);
    for (const { content } of bundle.parts) checkPart(content, bundle.cohort);
  }
  if (manifest.resolutions.length || plan.resolutions.length || bundle.resolutions.length) throw new UnsupportedResolutions();
  const { generation, hub } = planIdentity(bundle);
  if (plan.bundleSha256 !== evidenceDigest(bundle) || generation !== plan.generation || hub !== plan.hub ||
      canonicalScopedJson(bundle.parts.map(part => part.content)) !== canonicalScopedJson(manifest.parts)) {
    throw new Error("Inventory does not match confirmed plan");
  }
  const writers = bundle.parts.map(part => part.content.machine);
  const pins: ReplayedCut["pins"][number][] = [], placements: ReplayedCut["placements"][number][] = [];
  const owners: Owner[] = [], missing: Owner[] = [], backup: Sha[] = [];
  const context: RetiredCopy[] = [];
  for (const { content: part, sha256 } of bundle.parts) {
    if (part.errors.length || part.machineDirectory.kind !== "present" || !part.catalog || !part.journal ||
        part.sources.machine !== part.machine) throw new Error("Incomplete collector evidence");
    const machine = part.machine;
    for (const file of part.files) {
      const input = file.inventory, project = input?.storeKey;
      const named = (ref: { part: string; file: string }) => ref.part === sha256 && ref.file === file.path;
      if (retiredNativeCopy(part, file)) {
        const link = part.catalog!.tables.roam_store_links!.rows.find(row => row.store_key === project)!;
        const target = part.files.find(candidate => candidate.path === link.file)!;
        if (!bundle.stores.some(named) || !bundle.holders.some(holder => holder.key === project && holder.parts.includes(sha256))) {
          throw new Error("Unlisted retired source");
        }
        context.push({ machine, source: file, target });
        continue;
      }
      if (file.kind !== "present" || file.errors.length || !input || !project || !input.stream || input.version !== 14 ||
          !bundle.stores.some(named) || !bundle.writers.some(named) ||
          !bundle.holders.some(holder => holder.key === project && holder.parts.includes(sha256))) {
        throw new Error("Unlisted or unresolved store or writer");
      }
      const instance = input.file.instance;
      pins.push({ machine, key: project, instance, stream: input.stream });
      // These are the exact source bytes that apply must back up and verify, not a claim of a previous backup.
      backup.push(input.file.sha256 as Sha);
      if (file.scope !== "worktree") continue;
      const findings = verdicts.filter(item => item.machine === machine && item.file === file.path);
      if (!findings.length || findings.some(v => !v.candidate || v.classification !== "roamed" || !v.root || !v.owner?.epoch ||
          v.unresolved.length)) throw new Error("Unresolved worktree evidence");
      for (const verdict of findings) {
        const root = verdict.root!, home = verdict.owner!;
        placements.push({ machine, project, root, home: home.machine, epoch: home.epoch!, generation });
      }
      for (const row of input.tables.sessions!.rows) {
        const origin = bundle.parts.find(other => other.content.machine === row.origin_machine)?.content;
        if (!origin || typeof row.id !== "string") throw new Error("Unproved session origin");
        let session = row.id;
        const seen = new Set<string>();
        let parent: string | undefined;
        for (;;) {
          if (seen.has(session)) throw new Error("Cyclic ancestry");
          seen.add(session);
          const links = origin.childBindings.filter(link => link.child === session);
          if (!links.length) break;
          if (links.length !== 1) throw new Error("Conflicting ancestry");
          parent ??= links[0].parent;
          session = links[0].parent;
        }
        if (!findings.some(v => v.root === session)) throw new Error("Unproved root identity");
        owners.push({ machine, project, instance, session: row.id, root: session, ...(parent ? { parent } : {}) });
      }
    }
  }
  const sessionTriggers = new Set(GENERATED_SESSION_ROW_TRIGGERS.map(trigger => trigger.name));
  for (const { target } of context) {
    const input = target.inventory!;
    if (input.scope !== "worktree") continue;
    for (const table of ["decisions", "status_reports", "status_pull_requests"]) {
      if (input.schema.some(row => row.type === "table" && row.name === table)) continue;
      const reserved = [table, `idx_${table}_roam_key`, ...(table === "decisions" ? ["idx_decisions_session_answer_seq"] : [])];
      if (input.schema.some(row => typeof row.name === "string" && (row.type === "trigger"
        ? sessionTriggers.has(row.name) : reserved.includes(row.name.toLowerCase())))) {
        throw new Error("Conflicting newly introduced session table schema");
      }
    }
  }
  return { facts: { hub, release: plan.releaseDigest, limit: plan.limit, generation, writers, observed: writers, owners, missing,
    pins, placements, backup, operations: [], readDeparture: readDepartures(bundle.parts.map(part => part.content) as unknown as ReplayPart[], pending) }, context };
}
