import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { paths } from "@spider/db-core";

const piPackage = resolve("node_modules/@earendil-works/pi-coding-agent");
const patch = resolve("scripts/patch-pi-resume-by-name.py");
const scratch = paths.scratch("worktree", process.cwd());
let root: string;
let dist: string;
let backup: string;

const cases = {
  named: ["--resume", "spiderman"],
  missing: ["--resume", "missing"],
  plain: ["--resume"],
  casing: ["-r", "DOCS"],
  global: ["--resume", "remote only"],
  duplicates: ["--resume", "duplicate"],
  partial: ["--resume", "spider"],
  prompt: ["--resume", "spiderman", "--", "explicit prompt"],
  plainPrompt: ["--resume", "--", "explicit prompt"],
  file: ["--resume", "@context.md"],
  flag: ["--resume", "--offline"],
} as const;

type Selection = { file: string; messages: string[]; pickerQueries: (string | null)[]; files: string[] };
let results: Record<keyof typeof cases, Selection>;

const probe = `
import { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, join } from "node:path";
import { parseArgs } from "./pi/dist/cli/args.js";
import { getDefaultSessionDir } from "./pi/dist/core/session-manager.js";

const cwd = join(process.cwd(), "local");
const remote = join(process.cwd(), "remote");
for (const project of [cwd, remote]) mkdirSync(project);
const timestamp = "2025-01-01T00:00:00.000Z";
function session(project, id, name) {
  const file = join(getDefaultSessionDir(project), id + ".jsonl");
  const entries = [
    { type: "session", version: 3, id, timestamp, cwd: project },
    { type: "session_info", id: "00000001", parentId: null, timestamp, name },
    { type: "message", id: "00000002", parentId: "00000001", timestamp,
      message: { role: "user", content: "Fixture history", timestamp: Date.parse(timestamp) } },
  ];
  writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join("\\n") + "\\n");
  return file;
}
session(remote, "remote-spiderman", "Spiderman");
session(cwd, "local-spiderman", "spiderman");
session(remote, "remote-only", "Remote Only");
session(cwd, "duplicate-a", "duplicate");
session(cwd, "duplicate-b", "Duplicate");
const docs = session(cwd, "docs", "Docs");

// Stand in for a user's picker selection. Keep the actual Pi parser,
// discovery, precedence, and session opening code in the test.
const pickerQueries = [];
globalThis.chooseTestSession = (query) => {
  pickerQueries.push(query ?? null);
  return docs;
};
const picker = new URL("./pi/dist/cli/session-picker.js", import.meta.url).href;
const hooks = registerHooks({ load(url, context, next) {
  if (url !== picker) return next(url, context);
  return { shortCircuit: true, format: "module",
    source: "export async function selectSession(a, b, settings, query) { return globalThis.chooseTestSession(query); }" };
} });
try {
  const { createSessionManager } = await import("./pi/dist/main.js");
  const results = {};
  for (const [label, args] of Object.entries(JSON.parse(process.argv[2]))) {
    const parsed = parseArgs(args);
    const session = await createSessionManager(parsed, cwd);
    results[label] = { file: basename(session.getSessionFile()), messages: parsed.messages,
      pickerQueries: pickerQueries.splice(0), files: parsed.fileArgs };
  }
  console.log(JSON.stringify(results));
} finally {
  hooks.deregister();
}
`;

beforeAll(() => {
  mkdirSync(scratch, { recursive: true });
  root = mkdtempSync(join(scratch, "pi-resume-test-"));
  const pi = join(root, "pi");
  dist = join(pi, "dist");
  backup = join(root, "backup");
  mkdirSync(pi);
  cpSync(join(piPackage, "dist"), dist, { recursive: true });
  cpSync(join(piPackage, "package.json"), join(pi, "package.json"));
  const nestedDependencies = join(piPackage, "node_modules");
  if (existsSync(nestedDependencies)) symlinkSync(nestedDependencies, join(pi, "node_modules"), "dir");
  if (existsSync(patch)) execFileSync("python3", [patch, "--root", dist, "--backup-dir", backup]);
  const file = join(root, "probe.mjs");
  writeFileSync(file, probe);
  results = JSON.parse(execFileSync(process.execPath, [file, JSON.stringify(cases)], {
    cwd: root,
    env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent") },
    encoding: "utf8",
  }));
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

it("opens the named session without a prompt or picker, preferring the current directory", () => {
  expect(results.named).toEqual({ file: "local-spiderman.jsonl", messages: [], pickerQueries: [], files: [] });
});

it("opens the picker with the missing name as a query, not a prompt", () => {
  expect(results.missing).toEqual({ file: "docs.jsonl", messages: [], pickerQueries: ["missing"], files: [] });
});

it("still opens the unfiltered picker with plain --resume", () => {
  expect(results.plain).toEqual({ file: "docs.jsonl", messages: [], pickerQueries: [null], files: [] });
});

it("matches display names case-insensitively with -r", () => {
  expect(results.casing).toEqual({ file: "docs.jsonl", messages: [], pickerQueries: [], files: [] });
});

it("opens the unique match from another directory when there is no local match", () => {
  expect(results.global).toEqual({ file: "remote-only.jsonl", messages: [], pickerQueries: [], files: [] });
});

it("lets the user choose when more than one session has the name", () => {
  expect(results.duplicates).toEqual({ file: "docs.jsonl", messages: [], pickerQueries: ["duplicate"], files: [] });
});

it("does not open a session automatically for a partial name", () => {
  expect(results.partial).toEqual({ file: "docs.jsonl", messages: [], pickerQueries: ["spider"], files: [] });
});

it("consumes only the name and keeps an explicit prompt after --", () => {
  expect(results.prompt).toEqual({ file: "local-spiderman.jsonl", messages: ["explicit prompt"], pickerQueries: [], files: [] });
});

it("does not consume an explicit prompt, file argument, or flag as a name", () => {
  expect(results.plainPrompt).toEqual({ file: "docs.jsonl", messages: ["explicit prompt"], pickerQueries: [null], files: [] });
  expect(results.file).toEqual({ file: "docs.jsonl", messages: [], pickerQueries: [null], files: ["context.md"] });
  expect(results.flag).toEqual({ file: "docs.jsonl", messages: [], pickerQueries: [null], files: [] });
});

it("backs up stock Pi and reports that the patch is applied without rewriting on a second run", () => {
  const args = join(dist, "cli/args.js");
  const pristine = readFileSync(join(piPackage, "dist/cli/args.js"));
  const patched = readFileSync(args);
  expect(patched).not.toEqual(pristine);
  expect(readFileSync(join(backup, "cli/args.js"))).toEqual(pristine);
  expect(execFileSync("python3", [patch, "--check", "--root", dist], { encoding: "utf8" })).toMatch(/: APPLIED/);
  const duplicate = join(root, "duplicate-backup");
  execFileSync("python3", [patch, "--root", dist, "--backup-dir", duplicate]);
  expect(readdirSync(root)).not.toContain("duplicate-backup");
  expect(readFileSync(args)).toEqual(patched);
});

it("refuses an unknown Pi layout before changing any target or creating a backup", () => {
  const unsupported = join(root, "unsupported");
  const backupDir = join(root, "unsupported-backup");
  cpSync(join(piPackage, "dist"), unsupported, { recursive: true });
  writeFileSync(join(unsupported, "cli/session-picker.js"), "unsupported Pi picker");
  const result = spawnSync("python3", [patch, "--root", unsupported, "--backup-dir", backupDir], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).toMatch(/cli\/session-picker\.js: NOT FOUND/);
  expect(readdirSync(root)).not.toContain("unsupported-backup");
  expect(readFileSync(join(unsupported, "cli/args.js"))).toEqual(readFileSync(join(piPackage, "dist/cli/args.js")));
});
