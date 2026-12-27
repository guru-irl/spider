import { chmodSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb, openDbReadOnly } from "../db";
import { migrate } from "../migrate";
import { scopedStoreFileIdentity } from "../roam/scoped-prefix";
import { collectNativeEvidence } from "../roam/upgrade-native";
import { upgradeDiagnostic } from "../roam/upgrade-diagnostic";
import { assertStartupUpgradeSafe, readUpgrade } from "../roam/upgrade-state";
import { HUB, nativeInput } from "./fixtures/upgrade-plan";

const renamed = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, statSync: ((path, options) => {
    const stat = fs.statSync(path, options as { bigint: true });
    if (typeof path !== "string" || !renamed.has(path)) return stat;
    return new Proxy(stat, { get(target, property, receiver) {
      if (property === "dev") {
        const dev = Reflect.get(target, property, receiver) as number | bigint;
        return typeof dev === "bigint" ? dev ^ 1n : dev ^ 1;
      }
      return Reflect.get(target, property, receiver);
    } });
  }) as typeof fs.statSync };
});

it("retains converted native global, project and repo identities across device renumbering", () => {
  const fixture = nativeInput(true), source = fixture.sources[0];
  vi.stubEnv("PI_CODING_AGENT_DIR", fixture.root);
  chmodSync(join(source.globalRoot, "roam"), 0o700);
  const options = { machineId: HUB, globalRoot: source.globalRoot };
  const paths = [join(source.globalRoot, "spider.db"), fixture.workFiles[0], source.repos[0].path];
  const scopes = ["global", "worktree", "repo"] as const;
  const dbs = paths.map(path => openDb(path));
  try {
    dbs.forEach((db, i) => migrate(db, scopes[i], options));
    const saved = dbs.map(db => readUpgrade(db));
    expect(saved.map(proof => proof.kind)).toEqual(["native", "native", "native"]);
    paths.forEach(path => renamed.add(path));
    dbs.forEach((db, i) => {
      expect(() => assertStartupUpgradeSafe(db, 15, HUB, scopes[i])).not.toThrow();
      expect(scopedStoreFileIdentity(db).instance).toBe(saved[i].instance);
      expect(readUpgrade(db)).toEqual(saved[i]);
    });
    const evidence = collectNativeEvidence(dbs[1], "worktree", source.globalRoot);
    expect(evidence.files.map(entry => entry.inventory.file.instance)).toEqual(saved.map(proof => proof.instance));
    const readonly = openDbReadOnly(paths[0])!;
    try { expect(upgradeDiagnostic(readonly, undefined, paths[0])).toEqual([]); }
    finally { readonly.close(); }
  } finally {
    renamed.clear(); vi.unstubAllEnvs(); dbs.forEach(db => db.close());
  }
});
