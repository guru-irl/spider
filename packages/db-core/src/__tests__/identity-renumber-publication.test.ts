import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../db";
import { migrate } from "../migrate";
import { ensurePrivateStoreLink } from "../roam/repo-map";

const state = vi.hoisted(() => ({ interrupt: false, retain: false, temp: "", file: "", renamed: false }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs,
    linkSync(from: Parameters<typeof fs.linkSync>[0], to: Parameters<typeof fs.linkSync>[1]) {
      fs.linkSync(from, to);
      if (state.interrupt && String(from).includes("/.store-")) {
        state.temp = String(from); state.file = String(to);
        throw new Error("interrupted publication");
      }
    },
    unlinkSync(path: Parameters<typeof fs.unlinkSync>[0]) {
      if (!state.interrupt || !state.retain || String(path) !== state.temp) fs.unlinkSync(path);
    },
    statSync: ((path, options) => {
      const stat = fs.statSync(path, options as { bigint: true });
      if (!state.renamed || typeof path !== "string" || (path !== state.temp && path !== state.file)) return stat;
      return new Proxy(stat, { get(target, property, receiver) {
        if (property === "dev") {
          const dev = Reflect.get(target, property, receiver) as number | bigint;
          return typeof dev === "bigint" ? dev ^ 1n : dev ^ 1;
        }
        return Reflect.get(target, property, receiver);
      } });
    }) as typeof fs.statSync,
  };
});

it.each([false, true])("resumes an interrupted private publication after renumbering, temp retained: %s", retained => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "renumber-publication-")), global = openDb(join(root, "global.db"));
  onTestFinished(() => { state.interrupt = false; state.renamed = false; global.close(); rmSync(root, { recursive: true, force: true }); });
  const machine = "11111111-1111-4111-8111-111111111111", key = "worktree:repo:private";
  migrate(global, "global", { machineId: machine, globalRoot: root });
  state.temp = ""; state.file = ""; state.retain = retained; state.interrupt = true;
  expect(() => ensurePrivateStoreLink(global, key, machine)).toThrow("interrupted publication");
  state.interrupt = false; state.renamed = true;
  expect(existsSync(state.temp)).toBe(retained);
  expect(() => ensurePrivateStoreLink(global, key, machine)).not.toThrow();
  expect(existsSync(state.temp)).toBe(false);
  expect(ensurePrivateStoreLink(global, key, machine).file).toBe(state.file);
});
