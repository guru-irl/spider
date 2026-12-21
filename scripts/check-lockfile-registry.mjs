#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, posix } from "node:path";

const harmlessSettings = new Set(["save-exact", "engine-strict", "fund", "audit", "package-lock", "lockfile-version"]);
const sha512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

// Deployment uses npm's platform metadata and package paths. Keep the generated
// release lock, but never let it select a different registry package or edge.
function releasePackages() {
  let lock;
  try { lock = JSON.parse(readFileSync("package-lock.json", "utf8")); }
  catch { throw new Error("Cannot parse package-lock.json"); }
  if (lock?.lockfileVersion !== 3 || !lock.packages?.[""]) throw new Error("Expected an npm v3 release lock");
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (!path.includes("node_modules/")) {
      if (pkg.resolved || (path && !/^packages\/[a-z0-9-]+$/.test(path))) throw new Error("Invalid release workspace");
      continue;
    }
    const name = path.split("node_modules/").at(-1);
    if (pkg.link) {
      if (lock.packages[pkg.resolved]?.name !== name || !/^packages\/[a-z0-9-]+$/.test(pkg.resolved)) {
        throw new Error("Invalid release workspace link");
      }
      continue;
    }
    const url = `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${pkg.version}.tgz`;
    if (pkg.resolved !== url || !sha512.test(pkg.integrity)) throw new Error("Expected public npm tarballs with sha512 integrity");
  }
  return lock.packages;
}

function compareLocks(packages, lock) {
  const snapshots = new Map();
  for (const [key, snapshot] of Object.entries(lock.snapshots)) {
    const id = key.split("(")[0];
    if (!snapshots.has(id)) snapshots.set(id, []);
    snapshots.get(id).push(snapshot);
  }
  const seen = new Set();
  for (const [path, pkg] of Object.entries(packages)) {
    if (pkg.link) continue;
    const workspace = !path.includes("node_modules/");
    const id = `${path.split("node_modules/").at(-1)}@${pkg.version}`;
    if (!workspace) {
      if (lock.packages[id]?.resolution.integrity !== pkg.integrity || !snapshots.has(id)) throw new Error("Release package or integrity differs from pnpm");
      seen.add(id);
    }
    for (const entry of workspace ? [lock.importers[path || "."]] : snapshots.get(id)) {
      if (!entry) throw new Error("Missing pnpm workspace");
      const edges = { ...entry.dependencies, ...entry.optionalDependencies, ...(workspace && entry.devDependencies) };
      const deps = { ...pkg.dependencies, ...pkg.optionalDependencies, ...(workspace && pkg.devDependencies) };
      // pnpm declares workspace links and the YAML reader explicitly at the
      // root. npm already resolves them through workspaces or transitive deps.
      for (const name of new Set([...Object.keys(deps), ...Object.keys(edges)])) {
        if (!Object.hasOwn(deps, name)) {
          if (!workspace && Object.hasOwn(lock.packages[id].peerDependencies ?? {}, name)) continue;
          if (path || (name !== "yaml" && !packages[`node_modules/${name}`]?.link)) throw new Error("Missing release dependency edge");
        }
        // npm resolves from the nearest node_modules, then walks up to root.
        let from = path, target;
        for (;;) {
          target = packages[`${from ? `${from}/` : ""}node_modules/${name}`];
          if (target || !from) break;
          from = from.slice(0, Math.max(0, from.lastIndexOf("/node_modules/")));
        }
        const ref = workspace ? edges[name]?.version : edges[name];
        const expected = target?.link ? `link:${posix.relative(path || ".", target.resolved)}` : target?.version;
        if (!expected || ref?.split("(")[0] !== expected) throw new Error("Release dependency edge differs from pnpm");
      }
    }
  }
  if (seen.size !== Object.keys(lock.packages).length) throw new Error("Missing release package");
}

// Check the raw files before installing anything, including URLs in comments.
// Do not print source text or parse diagnostics: they may contain credentials.
async function checkLock() {
  const text = readFileSync("pnpm-lock.yaml", "utf8");
  const workspace = readFileSync("pnpm-workspace.yaml", "utf8");
  if (/:\/\/|\btarball:|\bsha1-|\bregistry:/i.test(text + workspace)) {
    throw new Error("Use registry-independent resolutions with sha512 integrity");
  }
  const packages = releasePackages();
  if (process.argv[2] === "--preinstall") return;
  if (process.argv.length > 2) throw new Error("usage: node scripts/check-lockfile-registry.mjs [--preinstall]");
  const { parse } = await import("yaml");
  let lock;
  try { lock = parse(text, { maxAliasCount: 0, logLevel: "silent" }); }
  catch { throw new Error("Cannot parse pnpm-lock.yaml"); }
  if (lock?.lockfileVersion !== "9.0" || !lock.importers?.["."] || !lock.importers["packages/herdr"] ||
      !Object.keys(lock.packages ?? {}).length || !Object.keys(lock.snapshots ?? {}).length) {
    throw new Error("Expected a pnpm v9 workspace lock with Herdr, packages and snapshots");
  }
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]+)?$/i.test(key) ||
        Object.keys(entry?.resolution ?? {}).join() !== "integrity" || !sha512.test(entry.resolution.integrity)) {
      throw new Error("Expected only registry packages with sha512 integrity");
    }
  }
  for (const key of Object.keys(lock.snapshots)) {
    if (!Object.hasOwn(lock.packages, key.split("(")[0])) throw new Error("Snapshot lacks a registry resolution");
  }
  compareLocks(packages, lock);
}

try {
  await checkLock();
  const errors = [];
  let tracked;
  try {
    tracked = execFileSync("git", ["--no-optional-locks", "ls-files", "-z"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    throw new Error("cannot list Git-tracked .npmrc files");
  }
  for (const path of tracked.split("\0").filter(path => path && basename(path) === ".npmrc")) {
    let text;
    try { text = readFileSync(path, "utf8"); }
    catch { throw new Error("cannot read Git-tracked .npmrc file"); }
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      const trimmed = line.trim();
      if (!trimmed || /^[#;]/.test(trimmed)) continue;
      const equals = trimmed.indexOf("=");
      const key = (equals === -1 ? trimmed : trimmed.slice(0, equals)).trim().replace(/^['"]|['"]$/g, "").replace(/\[\]$/, "");
      if (!harmlessSettings.has(key.toLowerCase())) {
        // Never echo keys or values: both may carry private hosts or credentials.
        errors.push(`${path}:${index + 1}: npmrc setting is not allowed`);
      }
    }
  }
  if (errors.length) {
    console.error("check-lockfile-registry: FAILED\n" + [...new Set(errors)].map(error => `- ${error}`).join("\n"));
    process.exitCode = 1;
  } else {
    console.log("check-lockfile-registry: OK");
  }
} catch (error) {
  console.error(`check-lockfile-registry: ${error.message}`);
  process.exitCode = 1;
}
