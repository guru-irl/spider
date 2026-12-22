import { expect, it } from "vitest";
import { pruneOrphanChunks } from "../../../../scripts/build-id.mjs";

it("retains static and dynamic dependencies while removing orphan dynamic chunks", () => {
  const chunk = (isEntry: boolean, imports: string[] = [], dynamicImports: string[] = []) =>
    ({ type: "chunk", isEntry, imports, dynamicImports, referencedFiles: [] });
  const bundle = {
    "entry.mjs": chunk(true, ["static.js", "node:fs"], ["lazy.js"]),
    "second.mjs": chunk(true, [], ["second-lazy.js"]),
    "static.js": chunk(false, ["./transitive.js"]),
    "lazy.js": chunk(false),
    "transitive.js": chunk(false),
    "second-lazy.js": chunk(false),
    "orphan.js": chunk(false, ["entry.mjs"]),
    "orphan.js.map": { type: "asset" },
    "static.js.map": { type: "asset" },
    "resource.txt": { type: "asset" },
  };
  pruneOrphanChunks(bundle);
  expect(Object.keys(bundle).sort()).toEqual(["entry.mjs", "lazy.js", "resource.txt", "second-lazy.js", "second.mjs", "static.js", "static.js.map", "transitive.js"]);
});

it("refuses an output without an entry rather than deleting its chunks", () => {
  const bundle = { "unknown.js": { type: "chunk", isEntry: false, imports: [], dynamicImports: [], referencedFiles: [] } };
  expect(() => pruneOrphanChunks(bundle)).toThrow("single-file bundle has no entry");
  expect(bundle).toHaveProperty("unknown.js");
});
