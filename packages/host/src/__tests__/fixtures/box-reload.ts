import { paths } from "@spider/db-core";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { extensionShim } from "../../../../../scripts/extension-shim.mjs";

export function publishFile(file: string, text: string, mode = 0o600) {
  const temporary = `${file}.staging`;
  writeFileSync(temporary, text, { flag: "wx", mode });
  renameSync(temporary, file);
}

export function boxReloadFiles(root: string) {
  const globalRoot = join(root, "global");
  const pointer = join(globalRoot, "roam", "active-release.json");
  const agentDir = join(root, "agent");
  const shim = join(agentDir, "extensions", "spider.ts");
  for (const file of [pointer, shim]) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const prior = paths.globalRoot;
  onTestFinished(() => { paths.globalRoot = prior; });
  paths.globalRoot = globalRoot;
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const release = (id: "a" | "b" | "c", prefix = root) => join(prefix, "npm", "spider-releases", id.repeat(64), "node_modules", "@guru-irl", "spider");
  const bundle = (id: "a" | "b" | "c") => join(release(id), "dist", "extension.js");
  const writeShim = (id: "a" | "b" | "c") => publishFile(shim, extensionShim(bundle(id)));
  const writePointer = (id: "a" | "b" | "c") => publishFile(pointer, JSON.stringify(release(id)));
  return { agentDir, release, bundle, shim, pointer, writeShim, writePointer,
    activate(id: "a" | "b" | "c") { writeShim(id); writePointer(id); },
    install(id: "a" | "b" | "c", banner: string, code = "") {
      const file = bundle(id);
      mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
      publishFile(file, banner + code, 0o644);
      publishFile(`${file}.ready`, banner, 0o644);
    },
  };
}
