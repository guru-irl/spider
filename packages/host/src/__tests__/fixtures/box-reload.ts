import { paths } from "@spider/db-core";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";

const require = createRequire(import.meta.url);
const { extensionShim }: { extensionShim: (bundle: string) => string } = require("../../../../../scripts/extension-shim.mjs");

type ReleaseId = "a" | "b" | "c";
interface BoxReloadFiles {
  agentDir: string;
  pointer: string;
  shim: string;
  release(id: ReleaseId, prefix?: string): string;
  bundle(id: ReleaseId): string;
  writeShim(id: ReleaseId): void;
  writePointer(id: ReleaseId): void;
  activate(id: ReleaseId): void;
  install(id: ReleaseId, banner: string, code?: string): void;
}

export function publishFile(file: string, text: string, mode = 0o600): void {
  const temporary = `${file}.staging`;
  writeFileSync(temporary, text, { flag: "wx", mode });
  renameSync(temporary, file);
}

export function publishBoxShim(shim: string, bundle: string, mode?: number): void {
  publishFile(shim, extensionShim(bundle), mode);
}

export function boxReloadFiles(root: string): BoxReloadFiles {
  const globalRoot = join(root, "global");
  const pointer = join(globalRoot, "roam", "active-release.json");
  const agentDir = join(root, "agent");
  const shim = join(agentDir, "extensions", "spider.ts");
  for (const file of [pointer, shim]) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const prior = paths.globalRoot;
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  onTestFinished(() => { paths.globalRoot = prior; });
  onTestFinished(() => {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
  });
  paths.globalRoot = globalRoot;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const release = (id: ReleaseId, prefix = root) => join(prefix, "npm", "spider-releases", id.repeat(64), "node_modules", "@guru-irl", "spider");
  const bundle = (id: ReleaseId) => join(release(id), "dist", "extension.js");
  const writeShim = (id: ReleaseId) => publishBoxShim(shim, bundle(id));
  const writePointer = (id: ReleaseId) => publishFile(pointer, JSON.stringify(release(id)));
  return { agentDir, release, bundle, shim, pointer, writeShim, writePointer,
    activate(id) { writeShim(id); writePointer(id); },
    install(id, banner, code = "") {
      const file = bundle(id);
      mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
      publishFile(file, banner + code, 0o644);
      publishFile(`${file}.ready`, banner, 0o644);
    },
  };
}
