import { paths } from "@spider/db-core";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { onTestFinished, vi } from "vitest";

const require = createRequire(import.meta.url);
export const { extensionShim }: { extensionShim: (bundle: string | undefined, dev?: boolean, options?: { testSqliteMaps?: boolean }) => string } = require("../../../../../scripts/extension-shim.mjs");

type ReleaseId = "a" | "b" | "c";
interface BoxReloadFiles {
  agentDir: string;
  globalRoot: string;
  pointer: string;
  shim: string;
  release(id: ReleaseId, prefix?: string): string;
  bundle(id: ReleaseId): string;
  ready(id: ReleaseId): string;
  writeShim(id: ReleaseId): void;
  writePointer(id: ReleaseId): void;
  activate(id: ReleaseId): void;
  install(id: ReleaseId, banner: string, code?: string): void;
}

export function publishFile(file: string, text: string | Uint8Array, mode = 0o600): void {
  const temporary = `${file}.staging`;
  writeFileSync(temporary, text, { flag: "wx", mode });
  renameSync(temporary, file);
}

export function publishBoxShim(shim: string, bundle: string, mode?: number): void {
  publishFile(shim, extensionShim(bundle), mode);
}

export function boxPublication(root: string, { testSqliteMaps = false }: { testSqliteMaps?: boolean } = {}): BoxReloadFiles {
  const globalRoot = join(root, "global");
  const pointer = join(globalRoot, "roam", "active-release.json");
  const agentDir = join(root, "agent");
  const shim = join(agentDir, "extensions", "spider.ts");
  for (const file of [pointer, shim]) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const release = (id: ReleaseId, prefix = root) => join(prefix, "npm", "spider-releases", id.repeat(64), "node_modules", "@guru-irl", "spider");
  const bundle = (id: ReleaseId) => join(release(id), "dist", "extension.js");
  const ready = (id: ReleaseId) => `${bundle(id)}.ready`;
  const writeShim = (id: ReleaseId) => publishFile(shim, extensionShim(bundle(id), false, { testSqliteMaps }));
  const writePointer = (id: ReleaseId) => publishFile(pointer, JSON.stringify(release(id)));
  return { agentDir, globalRoot, release, bundle, ready, shim, pointer, writeShim, writePointer,
    activate(id) { writeShim(id); writePointer(id); },
    install(id, banner, code = "") {
      const file = bundle(id);
      mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
      publishFile(file, banner + code, 0o644);
      publishFile(ready(id), banner, 0o644);
    },
  };
}

export function boxReloadFiles(root: string, options?: { testSqliteMaps?: boolean }): BoxReloadFiles {
  const box = boxPublication(root, options);
  const prior = paths.globalRoot;
  onTestFinished(() => { paths.globalRoot = prior; });
  onTestFinished(() => { vi.unstubAllEnvs(); });
  paths.globalRoot = box.globalRoot;
  vi.stubEnv("PI_CODING_AGENT_DIR", box.agentDir);
  return box;
}
