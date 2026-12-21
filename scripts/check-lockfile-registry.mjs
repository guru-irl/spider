#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const harmlessSettings = new Set(["save-exact", "engine-strict", "fund", "audit", "package-lock", "lockfile-version"]);
const sha512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

// Check the raw files before installing anything, including URLs in comments.
// Do not print source text or parse diagnostics: they may contain credentials.
async function checkLock() {
  const text = readFileSync("pnpm-lock.yaml", "utf8");
  const workspace = readFileSync("pnpm-workspace.yaml", "utf8");
  if (/:\/\/|\btarball:|\bsha1-|\bregistry:/i.test(text + workspace)) {
    throw new Error("Use registry-independent resolutions with sha512 integrity");
  }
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
