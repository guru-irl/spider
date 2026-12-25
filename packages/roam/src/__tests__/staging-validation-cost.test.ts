import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { stageArtifact } from "../artifacts";
import { DEFAULT_LIMITS } from "../contracts";
import { openStaging } from "../staging";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const hubId = "00000000-0000-4000-8000-000000000001";

it("validates a missing-chunk inventory without rescanning the manifest for every chunk", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-inventory")), "inventory-")); roots.push(root);
  const source = join(root, "source"), limits = { ...DEFAULT_LIMITS, chunkBytes: 1 };
  writeFileSync(source, Buffer.alloc(32, 7));
  const manifest = await stageArtifact(source, "session", limits, { root: join(root, "source-staging") });
  const store = openStaging(join(root, "incoming"), hubId, limits);
  try {
    store.declare(manifest, "inventory");
    let reads = 0;
    const chunks = new Proxy(manifest.chunks, { get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    } });
    expect(store.missing({ ...manifest, chunks })).toEqual(Array.from({ length: 32 }, (_, index) => index));
    expect(reads).toBeLessThan(32 * 8);
    const invalid = { ...manifest, chunks: manifest.chunks.map((chunk, index) => index === 31 ? { ...chunk, sha256: "bad" } : chunk) };
    expect(() => store.missing(invalid)).toThrow();
    expect(() => store.chunkFile(invalid, 0)).toThrow();
    expect(() => store.receive(invalid, 0, Buffer.from([7]))).toThrow();
  } finally { store.close(); }
});

