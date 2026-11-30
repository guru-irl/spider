import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); }
  catch (error) {
    if (error.code === "ERR_MODULE_NOT_FOUND" && specifier.startsWith(".")) return next(`${specifier}.ts`, context);
    throw error;
  }
} });

const [archive, file, scope, globalRoot] = process.argv.slice(2);
process.env.SPIDER_GLOBAL_ROOT = globalRoot;
const archived = path => pathToFileURL(resolve(archive, "packages/db-core/src", path)).href;
const { openDbAt } = await import(archived("registry.ts"));
const { validateRoamLayout } = await import(archived("roam/layout.ts"));
const queries = {
  global: "SELECT content FROM global_memory WHERE uuid = 'ordinary'",
  repo: "SELECT content FROM memory WHERE uuid = 'ordinary'",
  worktree: "SELECT name FROM sessions WHERE id = 'session-1'",
};
const db = openDbAt(file, scope);
try {
  const layout = validateRoamLayout(db, scope, "inspect");
  console.log(JSON.stringify({ version: db.pragma("user_version"), triggerDrift: layout.triggerDrift,
    row: db.prepare(queries[scope]).pluck().get() }));
} finally { db.close(); }
