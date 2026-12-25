import { afterEach, expect, it, vi } from "vitest";
import nodeFs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { stageArtifact } from "../artifacts";
import { DEFAULT_LIMITS } from "../contracts";
import { openStaging } from "../staging";
import { resolveVerifiedArtifact } from "../relocate/transfer";
import type { RelocateAdapterOptions } from "../relocate/types";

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



it("rechecks the whole reconstructed file when it already exists", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-verify")), "verify-")); roots.push(root);
  const source = join(root, "source"), limits = { ...DEFAULT_LIMITS, chunkBytes: 4 };
  writeFileSync(source, "verified content");
  const manifest = await stageArtifact(source, "session", limits, { root: join(root, "source-staging") });
  const store = openStaging(join(root, "incoming"), hubId, limits);
  try {
    store.declare(manifest, "verify");
    const bytes = Buffer.from("verified content");
    for (const chunk of manifest.chunks) store.receive(manifest, chunk.index,
      bytes.subarray(chunk.index * 4, chunk.index * 4 + chunk.rawLength));
    const file = store.assemble(manifest);
    expect(store.assemble(manifest)).toBe(file);
    writeFileSync(file, Buffer.alloc(bytes.length, 0x78));
    expect(() => store.assemble(manifest)).toThrow(/digest/i);
  } finally { store.close(); }
});


it("reads the verified reconstruction once when preparing a move", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-resolve")), "resolve-")); roots.push(root);
  const source = join(root, "source"), stagingRoot = join(root, "roam", "staging");
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 4 }, bytes = Buffer.from("verified content");
  writeFileSync(source, bytes);
  const manifest = await stageArtifact(source, "session", limits, { root: join(root, "source-staging") });
  const store = openStaging(stagingRoot, hubId, limits);
  let file: string;
  try {
    store.declare(manifest, "resolve");
    for (const chunk of manifest.chunks) store.receive(manifest, chunk.index,
      bytes.subarray(chunk.index * 4, chunk.index * 4 + chunk.rawLength));
    file = store.assemble(manifest);
  } finally { store.close(); }
  let opens = 0;
  const open = nodeFs.openSync;
  const spy = vi.spyOn(nodeFs, "openSync").mockImplementation((path, flags, mode) => {
    if (path === file) opens++;
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    const resolved = await resolveVerifiedArtifact(manifest, hubId, { root, limits } as RelocateAdapterOptions);
    expect(resolved).toBe(file);
    expect(opens).toBe(1);
    expect(readFileSync(resolved)).toEqual(bytes);
  } finally { spy.mockRestore(); syncBuiltinESMExports(); }
});
