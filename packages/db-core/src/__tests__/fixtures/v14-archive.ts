import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

export function verifyV14Archive(root: string | undefined, variable: string, expectedCount: number, expectedDigest: string): { count: number; digest: string } {
  const hint = `Run bash scripts/ci/roam-v14-source.sh --offline and follow the README shell instructions.`;
  if (!root) throw new Error(`${variable} is missing. ${hint}`);
  const base = resolve(root);
  const lines: { path: string; hash: string }[] = [];
  function visit(path: string): void {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) throw new Error(`link: ${path}`);
    if (entry.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name));
    } else if (entry.isFile()) {
      if (entry.nlink !== 1) throw new Error(`link: ${path}`);
      lines.push({ path: relative(base, path).split(sep).join("/"), hash: createHash("sha256").update(readFileSync(path)).digest("hex") });
    } else {
      throw new Error(`non-file: ${path}`);
    }
  }
  try { visit(base); } catch (error) {
    throw new Error(`${variable} is missing or invalid. ${hint}`, { cause: error });
  }
  lines.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const manifest = lines.map(({ path, hash }) => `${hash}  ${path}\n`).join("");
  const actual = { count: lines.length, digest: createHash("sha256").update(manifest).digest("hex") };
  if (actual.count !== expectedCount || actual.digest !== expectedDigest) {
    throw new Error(`${variable} has incorrect archive contents. ${hint}`);
  }
  return actual;
}
