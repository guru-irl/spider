import type { CheckedFile, HomeCut } from "@spider/db-core/roam/upgrade-contracts";
import { evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import type { MachineId } from "@spider/db-core/roam/types";
import { confirmUpgrade } from "./ledger-upgrade-check";
import type { Manifest } from "./ledger-upgrade-contracts";

export type Unit = { id: string; machine: MachineId; pass: "base" | "repo"; files: readonly string[]; requires: readonly string[]; exports: readonly string[] };

type MutableUnit = { id: string; machine: MachineId; pass: "base" | "repo"; files: string[]; requires: Set<string>; exports: string[] };
type Home = { file: CheckedFile; unit: MutableUnit; cut: Extract<HomeCut, { kind: "home" }> };

function origin(cut: Exclude<HomeCut, { kind: "native" }>): string {
  const { project, root, input, epoch, history, home } = cut;
  return canonicalScopedJson({ project, root, input, epoch, history, home });
}

function repoKey(project: string): string {
  const split = project.lastIndexOf(":");
  if (!project.startsWith("worktree:") || split <= "worktree:".length) throw new Error("Invalid worktree key");
  return `repo:${project.slice("worktree:".length, split)}`;
}

/** Derive units only from the same checked cohort that will be applied. */
export function orderLedger(manifest: Manifest, confirm: string): readonly Unit[] {
  const { files, context } = confirmUpgrade(manifest, manifest.cohort, confirm, []);
  const hub = manifest.evidence?.plan.hub;
  if (!hub || !files.length) throw new Error("Missing confirmed cohort");
  const units = new Map<CheckedFile, MutableUnit>();
  const ids = new Set<string>(), paths = new Set<string>(), instances = new Set<string>();
  for (const file of files) {
    const { scope } = file.inventory;
    if (scope !== "global" && scope !== "worktree" && scope !== "repo") throw new Error("Unsupported target scope");
    const { path, instance } = file.inventory.file;
    const pathKey = canonicalScopedJson([file.machine, path]);
    if (!path || !instance || paths.has(pathKey) || instances.has(instance) ||
        context.some(copy => copy.machine === file.machine && copy.source.path === path)) throw new Error("Duplicate or retired target");
    paths.add(pathKey); instances.add(instance);
    const pass = scope === "repo" ? "repo" : "base";
    const id = `unit:${evidenceDigest({ confirm, machine: file.machine, pass, path, instance })}`;
    if (ids.has(id)) throw new Error("Duplicate unit");
    ids.add(id);
    units.set(file, { id, machine: file.machine, pass, files: [path], requires: new Set(), exports: [] });
  }
  const homes: Home[] = [];
  for (const file of files) for (const cut of file.roots) {
    if (cut.kind !== "home") continue;
    if (file.inventory.scope !== "worktree" || cut.project !== file.inventory.storeKey ||
        cut.home.key !== cut.project || cut.home.machine !== file.machine || cut.home.instance !== file.inventory.file.instance ||
        cut.home.stream !== file.inventory.stream) throw new Error("Home cannot export its confirmed cut");
    const unit = units.get(file)!;
    if (homes.some(home => origin(home.cut) === origin(cut))) throw new Error("Duplicate home export");
    const originals = cut.rows.map(selected => {
      const sources = files.filter(source => source.inventory.file.instance === selected.instance);
      if (sources.length !== 1) throw new Error("Missing original source for home export");
      const source = sources[0];
      const rows = (source.inventory.tables.todos?.rows ?? []).filter(row => row.id === selected.id);
      if (rows.length !== 1) throw new Error("Missing original source row for home export");
      const row = rows[0], digest = evidenceDigest(row);
      const fields = { instance: selected.instance, id: row.id, session: row.session_id, uuid: row.uuid,
        seq: row.seq, text: row.text, created: row.created_at, updated: row.updated_at };
      if (row.done !== 0 || canonicalScopedJson(selected) !== canonicalScopedJson({ ...fields, digest: evidenceDigest(fields) }) ||
          !source.dispositions.some(item => item.instance === selected.instance && item.id === String(row.id) &&
            item.digest === digest && (item.kind === "convert" || item.kind === "replica"))) {
        throw new Error("Unmatched original source for home export");
      }
      return { instance: selected.instance, id: selected.id, digest };
    });
    homes.push({ file, unit, cut });
    unit.exports.push(`home:${evidenceDigest({ confirm, origin: origin(cut), rows: cut.rows, originals })}`);
  }
  for (const file of files) {
    const unit = units.get(file)!;
    for (const other of files) {
      if (other.machine !== file.machine || other === file) continue;
      if (unit.pass === "repo" && units.get(other)!.pass === "base" ||
          file.inventory.scope === "worktree" && other.inventory.scope === "global") {
        unit.requires.add(units.get(other)!.id);
      }
    }
    for (const cut of file.roots) {
      if (cut.kind !== "waiting") continue;
      const matches = homes.filter(home => origin(home.cut) === origin(cut));
      if (matches.length !== 1 || matches[0].unit === unit) throw new Error("Waiting root has no exportable home");
      unit.requires.add(matches[0].unit.id);
    }
    if (file.inventory.scope !== "repo") continue;
    if (!Object.hasOwn(file.inventory.tables, "todos") || file.inventory.tables.todos === undefined) {
      throw new Error("Missing repo todo inventory");
    }
    for (const row of file.inventory.tables.todos?.rows ?? []) {
      if (row.done === 1) continue;
      if (row.done !== 0 || typeof row.id !== "number" || !Number.isSafeInteger(row.id) ||
          typeof row.session_id !== "string" || typeof row.uuid !== "string") throw new Error("Invalid repo original");
      const disposition = file.dispositions.filter(item => item.instance === file.inventory.file.instance &&
        item.id === String(row.id) && item.digest === evidenceDigest(row) && (item.kind === "convert" || item.kind === "replica"));
      if (disposition.length !== 1) throw new Error("Unmatched repo disposition");
      const selected = { instance: file.inventory.file.instance, id: row.id, session: row.session_id, uuid: row.uuid,
        seq: row.seq, text: row.text, created: row.created_at, updated: row.updated_at };
      const matches = homes.filter(home => repoKey(home.cut.project) === file.inventory.storeKey &&
        home.cut.rows.some(source => canonicalScopedJson(source) === canonicalScopedJson({ ...selected, digest: evidenceDigest(selected) })));
      if (matches.length !== 1) throw new Error("Repo original lacks an exact home export");
      const match = matches[0];
      if (row.session_id !== match.cut.root && !files.some(source => source.machine === match.file.machine &&
          source.inventory.scope === "worktree" && source.childRoots?.some(child => child.session === row.session_id && child.root === match.cut.root))) {
        throw new Error("Unproved child root");
      }
      unit.requires.add(match.unit.id);
    }
  }
  const remaining = [...units.values()], ordered: Unit[] = [], emitted = new Set<string>();
  const compare = (a: MutableUnit, b: MutableUnit) => Number(a.machine === hub) - Number(b.machine === hub) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  while (remaining.length) {
    const available = remaining.filter(unit => [...unit.requires].every(id => emitted.has(id))).sort(compare);
    if (!available.length) throw new Error("Cyclic home dependencies");
    const unit = available[0];
    remaining.splice(remaining.indexOf(unit), 1);
    emitted.add(unit.id);
    ordered.push({ ...unit, requires: [...unit.requires].sort(), exports: unit.exports.sort() });
  }
  return ordered;
}
