import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import * as owner from "../deploy-owner";
import { canonicalJson } from "../deploy-wire";
import { deployFakes } from "./deploy-fakes";

const run = "00000000-0000-4000-8000-000000000003";
const other = "00000000-0000-4000-8000-000000000004";
const sha = "a".repeat(64);

test("reads only the route bound to the active run", async ({ onTestFinished }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-route-")));
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  const dir = join(root, "roam", "deploy");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const input = {
    release: { archiveSha256: sha, releaseSha256: sha, build: "fixture", pi: "fixture", lockSha256: sha, readyAt: 1, schema: 14 },
    approval: { version: 1, attempt: other, archiveSha256: sha, manifestSha256: sha, platformsSha256: sha,
      hub: "00000000-0000-4000-8000-000000000001", peers: [], controller: "fixture" },
  };
  const route = { socket: join(root, "fixture.sock"), coreId: "core-one" };
  const active = { version: 1, run, inputSha256: createHash("sha256").update(canonicalJson({ input, route })).digest("hex"),
    input, route, phase: "reserved", startedAt: 1 };
  const file = join(dir, "active.json");
  await writeFile(file, canonicalJson(active), { mode: 0o600 });
  expect(deployFakes().site.role).toBe("box");
  const readRoute = (Reflect.get(owner, "readRoute") ?? (async () => { throw Error("missing route reader"); })) as
    (root: string, run: string) => Promise<{ socket: string; coreId: string }>;
  await expect(readRoute(root, run)).resolves.toEqual(route);
  await expect(readRoute(root, other)).rejects.toThrow();
  await writeFile(`${file}.new`, canonicalJson({ ...active, route: { ...route, coreId: "changed" } }), { mode: 0o600, flag: "wx" });
  await rename(`${file}.new`, file);
  await expect(readRoute(root, run)).rejects.toThrow();
});
