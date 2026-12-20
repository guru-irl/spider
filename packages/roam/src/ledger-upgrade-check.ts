import type { CheckedFile, HomeProof } from "@spider/db-core/roam/upgrade-contracts";
import { checkedCut, evidenceDigest, type CollectedFile, type Owner, type ReplayedCut } from "@spider/db-core/roam/upgrade-evidence";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { parseJournalJson } from "@spider/db-core/roam/codec";
import type { LegacyInventory } from "@spider/db-core/roam/upgrade-input";
import { isBoxParticipant } from "./ledger-upgrade-moves";
import { replayUpgradeEvidence, type RetiredCopy } from "./ledger-upgrade-replay";
import type { Manifest, Resolution } from "./ledger-upgrade-contracts";

// F04 owns strict decoding, ancestry and catalog replay. No deserialized verdict
// or checked file is accepted in place of that independent replay.
function replay(bundle: Manifest) {
  const pending = new Set<string>();
  const { facts, context } = replayUpgradeEvidence(bundle, pending);
  const files: CollectedFile[] = [];
  for (const { content: part } of bundle.evidence!.bundle.parts) {
    if (part.version !== 1 && part.version !== 2 || part.cohort !== bundle.cohort) throw new Error("Different cohort part");
    // Inspect retained journal rows even if a checkpoint is missing: the
    // operation may have started before the first session ID was recorded.
    const journal = (part as typeof part & { journal?: { tables: LegacyInventory["tables"] } | null }).journal;
    for (const op of journal?.tables.roam_operations?.rows ?? []) {
      if (isBoxParticipant(op, part.machine, facts.hub)) {
        pending.add(canonicalScopedJson([part.machine, op.operation_id]));
        continue;
      }
      if (typeof op.result_json !== "string" || parseJournalJson(op.result_json) === null) throw new Error("Incomplete journal operation");
    }
    for (const freeze of journal?.tables.freeze_journal?.rows ?? []) {
      if (freeze.state !== "complete" && freeze.state !== "aborted") throw new Error("Unsettled freeze or undo");
    }
    for (const file of part.files) {
      if (file.kind !== "present" || !file.inventory || file.inventory.scope !== file.scope || file.path !== file.inventory.file.path) {
        throw new Error("Missing or substituted file");
      }
      if (!context.some(copy => copy.machine === part.machine && copy.source.path === file.path)) {
        files.push({ inventory: file.inventory, machine: part.machine, globalRoot: part.sources.globalRoot });
      }
    }
  }
  return { facts, files, pending, context };
}

type BoundResolution = Resolution & { source: string };

function bind(bundle: Manifest, choice: Resolution, { files, facts }: ReturnType<typeof replay>) {
  const { session, root, store } = choice;
  if ([session, root, store].some(v => typeof v !== "string" || !v.trim() || v.includes("*") || v.includes("\0"))) {
    throw new Error("Expected an exact session, root and store");
  }
  const affected = facts.missing.filter(o => o.session === session && o.root === root && o.project === store);
  if (!affected.length || facts.owners.some(o => o.session === session && o.root !== root)) throw new Error("Missing or conflicting session ancestry");
  for (const candidate of affected) {
    const file = files.find(f => f.machine === candidate.machine && f.inventory.file.instance === candidate.instance)?.inventory;
    const sessions = file?.tables.sessions?.rows.filter(r => r.id === session);
    if (!file || file.scope !== "worktree" || (file.storeKey ?? file.nativeProject) !== store || sessions?.length !== 1 ||
        (sessions[0].parent_session_id !== null && sessions[0].parent_session_id !== root) ||
        !file.tables.todos?.rows.some(r => r.session_id === session)) throw new Error("Contrary session ancestry or missing source");
    if (choice.disposition === "convert") {
      const placement = facts.placements.filter(p => p.root === root && p.project === store && p.machine === candidate.machine);
      const home = facts.hub ? (placement.length === 1 ? placement[0].home : undefined) : candidate.machine;
      if (home !== choice.home || !facts.owners.some(o => o.machine === home && o.session === root && o.root === root && o.project === store)) {
        throw new Error("Unproved conversion home");
      }
    } else if (choice.disposition !== "backup-only" || "home" in choice || !facts.backup.some(d => d === file.file.sha256) ||
        files.some(f => f.inventory.scope === "repo" && f.inventory.tables.todos?.rows.some(r => r.session_id === session && r.done !== 1))) {
      throw new Error("Unverified backup or open repo work");
    }
  }
  const decision: Resolution = choice.disposition === "convert" ? { session, store, root, disposition: "convert", home: choice.home } :
    { session, store, root, disposition: "backup-only" };
  const source = evidenceDigest({ ...bundle, resolutions: [], affected, decision });
  return { bound: { ...decision, source }, affected };
}

function decisions(bundle: Manifest, state: ReturnType<typeof replay>) {
  const { facts } = state;
  const owners = [...facts.owners], retired: Owner[] = [];
  const seen = new Set<string>();
  for (const choice of bundle.resolutions) {
    const { bound, affected } = bind(bundle, choice, state);
    if (seen.has(choice.session) || (choice as BoundResolution).source !== bound.source || evidenceDigest(choice) !== evidenceDigest(bound)) {
      throw new Error("Duplicate or changed resolution source");
    }
    seen.add(choice.session);
    (choice.disposition === "convert" ? owners : retired).push(...affected);
  }
  return { ...facts, owners, retired, missing: facts.missing.filter(o => !owners.includes(o) && !retired.includes(o)) };
}

export function resolveManifest(bundle: Manifest, choice: Resolution): Manifest {
  const state = replay(bundle);
  if (state.pending.size) throw new Error("Incomplete journal operation");
  const { bound } = bind(bundle, choice, state);
  const revised = { ...bundle, resolutions: [...bundle.resolutions, bound] };
  decisions(revised, state);
  return revised;
}

export function confirmUpgrade(bundle: Manifest, cohort: string, digest: string, homes: readonly HomeProof[]):
  { files: CheckedFile[]; context: RetiredCopy[] } {
  if (bundle.version !== 1 || !cohort.trim() || bundle.cohort !== cohort) throw new Error("Wrong cohort");
  const manifest = evidenceDigest(bundle.evidence?.plan ?? bundle);
  if (digest !== manifest) throw new Error("Wrong confirmation digest");
  const state = replay(bundle);
  const files = checkedCut(state.files, decisions(bundle, state), manifest, homes);
  // checkedCut replays every ordered departure before we accept any deferred box rows.
  if (state.pending.size) throw new Error("Undischarged participant operation");
  verifyHomeEvidence(files, homes);
  return { files, context: state.context };
}

export function confirmedFiles(bundle: Manifest, cohort: string, digest: string, homes: readonly HomeProof[]): CheckedFile[] {
  return confirmUpgrade(bundle, cohort, digest, homes).files;
}

/** A readback digest alone cannot identify which originals the home converted. */
export function verifyHomeEvidence(files: readonly CheckedFile[], homes: readonly HomeProof[]): void {
  const seen = new Set<string>();
  for (const proof of homes) {
    if (proof.kind !== "roaming" || proof.root.kind !== "home") throw new Error("Expected a committed roaming home");
    const { manifest, root, pin } = proof;
    const file = files.find(f => f.inventory.file.instance === pin.instance);
    const cut = file?.roots.find(c => c.root === root.value.root);
    if (!file || file.manifest !== manifest || cut?.kind !== "home") throw new Error("Unexpected committed home");
    const { kind: _kind, rows, ...origin } = cut;
    const { through: _through, digest: _digest, ...expectedPin } = cut.home;
    const { result, after, through, ids, envelopes, count, rows: snapshot, ...actual } = root.value;
    const id = canonicalScopedJson([pin.key, cut.root]);
    const numbers = new Map<string, number>();
    const mapping = rows.map(row => {
      const workId = `work:${JSON.stringify(["todo", row.session, row.uuid])}`;
      if (!numbers.has(workId)) numbers.set(workId, numbers.size + 1);
      return { workId, number: numbers.get(workId)!, instance: row.instance, id: row.id, session: row.session,
        uuid: row.uuid, digest: row.digest };
    }).sort((a, b) => a.number - b.number || (a.instance < b.instance ? -1 : a.instance > b.instance ? 1 : a.id - b.id));
    const description = { ...origin, after, through, ids, envelopes, count, rows: snapshot };
    const expected = { kind: "home", value: { ...description, result: evidenceDigest(description) }, mapping };
    const readback = evidenceDigest({ manifest, pin: expectedPin, root: expected });
    const sha = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
    if (seen.has(id) || result !== expected.value.result || canonicalScopedJson(actual) !== canonicalScopedJson(origin) ||
        !Number.isSafeInteger(after) || !Number.isSafeInteger(through) || after < cut.home.through || through - after !== ids.length ||
        !Array.isArray(ids) || !Array.isArray(envelopes) || envelopes.length !== ids.length || !envelopes.every(sha) ||
        new Set(ids).size !== ids.length || ids.some(value => typeof value !== "string" || !value) || !sha(snapshot) ||
        count !== numbers.size || ids.length !== (count ? 1 + count * 3 : 0) ||
        !count && (after !== cut.home.through || snapshot !== evidenceDigest([])) ||
        canonicalScopedJson(proof) !== canonicalScopedJson({ kind: "roaming", manifest, pin: expectedPin, root: expected, readback })) {
      throw new Error("Committed home differs from confirmed sources");
    }
    seen.add(id);
  }
}
