import { copyFileSync, cpSync, mkdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

export function stageSqliteWrapper(target: string): string {
  const source = dirname(require.resolve("better-sqlite3/package.json"));
  const addon = "build/Release/better_sqlite3.node";
  mkdirSync(join(target, "build/Release"), { recursive: true });
  copyFileSync(join(source, "package.json"), join(target, "package.json"));
  cpSync(join(source, "lib"), join(target, "lib"), { recursive: true });
  copyFileSync(join(source, addon), join(target, addon));
  return realpathSync(join(target, addon));
}

export function stageSqliteDependencies(modules: string): string {
  const addon = stageSqliteWrapper(join(modules, "better-sqlite3"));
  const bindings = createRequire(require.resolve("better-sqlite3")).resolve("bindings");
  const uri = createRequire(bindings).resolve("file-uri-to-path");
  for (const [name, entry] of [["bindings", bindings], ["file-uri-to-path", uri]]) {
    const folder = join(modules, name);
    mkdirSync(folder, { recursive: true });
    copyFileSync(entry, join(folder, name === "bindings" ? "bindings.js" : "index.js"));
    copyFileSync(join(dirname(entry), "package.json"), join(folder, "package.json"));
  }
  return addon;
}
