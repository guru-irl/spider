import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const scratchRoot = join(root, ".spider/scratch");
mkdirSync(scratchRoot, { recursive: true });
const scratch = mkdtempSync(join(scratchRoot, "sync-copilot-models-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let fixture: string;
let modelsPath: string;
let builtinPath: string;
let fakePath: string;

function installPi(name: string, catalog: string, version = "1.0.0") {
  const piRoot = join(fixture, name);
  const executable = join(piRoot, "dist/bundle/cli.js");
  const catalogPath = join(piRoot, "node_modules/@earendil-works/pi-ai/dist/providers/github-copilot.models.js");
  mkdirSync(join(piRoot, "dist/bundle"), { recursive: true });
  mkdirSync(join(piRoot, "dist/core"), { recursive: true });
  mkdirSync(join(piRoot, "node_modules/@earendil-works/pi-ai/dist/providers"), { recursive: true });
  writeFileSync(join(piRoot, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version, type: "module", main: "./dist/index.js" }));
  writeFileSync(join(piRoot, "dist/index.js"), `
import { readFileSync, writeFileSync } from 'node:fs';
let credential;
let credentialPath;
export class ModelRuntime {
  static async create(options) {
    if (options.authPath !== process.env.FIXTURE_HOME + '/.pi/agent/auth.json') throw new Error('wrong auth path');
    credentialPath = options.authPath;
    credential = JSON.parse(readFileSync(options.authPath, 'utf8'))['github-copilot'];
    return new ModelRuntime();
  }
  async getAuth(provider) {
    if (provider !== 'github-copilot') throw new Error('wrong provider');
    if (process.env.FIXTURE_AUTH_ERROR) throw new Error(process.env.FIXTURE_AUTH_ERROR);
    if (credential.expires < Date.now()) {
      credential = { ...credential, access: process.env.FIXTURE_REFRESHED_TOKEN, expires: Date.now() + 3600000,
        availableModelIds: JSON.parse(process.env.FIXTURE_REFRESHED_MODELS) };
      if (process.env.FIXTURE_PERSIST_AUTH === '1') writeFileSync(credentialPath, JSON.stringify({ 'github-copilot': credential }));
    }
    return { auth: { apiKey: credential.access }, source: 'OAuth' };
  }
  async settleCredentialWrites() {}
}
export function readStoredCredential(provider, authPath) {
  if (provider !== 'github-copilot' || authPath !== process.env.FIXTURE_HOME + '/.pi/agent/auth.json') throw new Error('wrong credential read');
  return process.env.FIXTURE_PERSIST_AUTH === '1' ? JSON.parse(readFileSync(authPath, 'utf8'))[provider] : credential;
}
`);
  writeFileSync(join(piRoot, "dist/core/model-config.js"), `export const ModelsJsonSchemas = { modelOverride: { properties: {
    name: {}, reasoning: {}, thinkingLevelMap: {}, input: {}, inputLimits: {}, cost: {}, promptCache: {},
    contextWindow: {}, maxTokens: {}, samplingParams: {}, samplingParamsByThinkingLevel: {}, headers: {}, compat: {}
  } } };\n`);
  writeFileSync(executable, "#!/usr/bin/env node\n");
  chmodSync(executable, 0o755);
  writeFileSync(catalogPath, catalog);
  return { piRoot, executable, catalogPath };
}

beforeEach(() => {
  fixture = mkdtempSync(join(scratch, "fixture-"));
  const agent = join(fixture, ".pi/agent");
  mkdirSync(agent, { recursive: true });
  modelsPath = join(agent, "models.json");
  const pi = installPi("pi-active", 'export const GITHUB_COPILOT_MODELS = [{ id: "fixture-builtin" }];\n');
  builtinPath = pi.catalogPath;
  fakePath = join(fixture, "bin");
  mkdirSync(fakePath);
  symlinkSync(pi.executable, join(fakePath, "pi"));
  // Isolate home, credentials, catalog discovery, and the HTTP request.
  // The script still reads and writes the fixture's real models.json.
  writeFileSync(join(fixture, "boundary.mjs"), `
import os from 'node:os';
import https from 'node:https';
import fs from 'node:fs';
import module from 'node:module';
import { EventEmitter } from 'node:events';
const originalRead = fs.readFileSync;
const originalExists = fs.existsSync;
const originalWrite = fs.writeFileSync;
if (process.env.FIXTURE_FAIL_BACKUP === '1') fs.copyFileSync = () => { throw new Error('fixture backup failed'); };
if (process.env.FIXTURE_FAIL_RENAME === '1') fs.renameSync = () => { throw new Error('fixture rename failed'); };
if (process.env.FIXTURE_FAIL_WRITE === '1') fs.writeFileSync = (path, data, ...args) => {
  if (typeof path === 'number' || String(path).startsWith(process.env.FIXTURE_HOME + '/.pi/agent/models.json')) {
    originalWrite(path, 'partial fixture', ...args);
    throw new Error('fixture write failed');
  }
  return originalWrite(path, data, ...args);
};
fs.existsSync = (path) => String(path) === process.env.FIXTURE_HOME + '/.pi/agent/auth.json' || originalExists(path);
fs.readFileSync = (path, ...args) => {
  if (String(path).endsWith('/auth.json')) {
    if (String(path) !== process.env.FIXTURE_HOME + '/.pi/agent/auth.json') throw new Error('unexpected credential read');
    if (process.env.FIXTURE_PERSIST_AUTH === '1') return originalRead(path, ...args);
    const models = JSON.parse(originalRead(process.env.FIXTURE_HOME + '/catalog.json', 'utf8')).data;
    const credential = process.env.FIXTURE_AUTH ? JSON.parse(process.env.FIXTURE_AUTH) :
      { type: 'oauth', access: 'fixture', refresh: 'fixture-refresh', expires: Date.now() + 3600000, availableModelIds: models.map(m => m.id) };
    return JSON.stringify({ 'github-copilot': credential });
  }
  return originalRead(path, ...args);
};
if (process.env.FIXTURE_REAL_PI === '1') {
  globalThis.fetch = async (url, options) => {
    if (url === 'https://api.github.com/copilot_internal/v2/token' && options.headers.Authorization === 'Bearer ' + process.env.FIXTURE_REFRESH_TOKEN) {
      return Response.json({ token: process.env.FIXTURE_REFRESHED_TOKEN, expires_at: Math.floor(Date.now() / 1000) + 3600 });
    }
    if (url === 'https://api.individual.githubcopilot.com/models' && options.headers.Authorization === 'Bearer ' + process.env.FIXTURE_REFRESHED_TOKEN) {
      return new Response(originalRead(process.env.FIXTURE_HOME + '/catalog.json', 'utf8'), { status: 200 });
    }
    throw new Error('unexpected OAuth request');
  };
}
if (process.env.FIXTURE_NATIVE_HOME === '1') {
  // Refuse to read auth/config if fixture home isolation is missing.
  if (process.env.HOME !== process.env.FIXTURE_HOME || process.env.USERPROFILE !== process.env.FIXTURE_HOME) {
    throw new Error('fixture HOME and USERPROFILE must be isolated');
  }
} else os.homedir = () => process.env.FIXTURE_HOME;
https.request = (url, options, callback) => {
  if (url !== 'https://api.githubcopilot.com/models' || options.method !== 'GET') throw new Error('unexpected catalog request');
  if (process.env.FIXTURE_EXPECT_TOKEN && options.headers.Authorization !== 'Bearer ' + process.env.FIXTURE_EXPECT_TOKEN) throw new Error('wrong request credential');
  if (process.env.FIXTURE_HTTP_ERROR) throw new Error(process.env.FIXTURE_HTTP_ERROR);
  const req = new EventEmitter();
  req.end = () => {
    const res = new EventEmitter();
    res.statusCode = Number(process.env.FIXTURE_HTTP_STATUS || 200);
    callback(res);
    res.emit('data', process.env.FIXTURE_HTTP_BODY || originalRead(process.env.FIXTURE_HOME + '/catalog.json', 'utf8'));
    res.emit('end');
  };
  return req;
};
module.syncBuiltinESMExports();
`);
});

function invoke(write = true, nativeHome = false, failBackup = false, script = join(root, "scripts/sync-copilot-models.mjs"), extraEnv: NodeJS.ProcessEnv = {}, cliArgs: string[] = []) {
  return spawnSync(process.execPath, ["--import", join(fixture, "boundary.mjs"), script, ...(write ? ["--write"] : []), ...cliArgs], {
    cwd: fixture, encoding: "utf8",
    env: { ...process.env, HOME: fixture, USERPROFILE: fixture, FIXTURE_HOME: fixture, PI_CODING_AGENT_DIR: undefined,
      PATH: fakePath, FIXTURE_NATIVE_HOME: nativeHome ? "1" : "0", FIXTURE_FAIL_BACKUP: failBackup ? "1" : "0",
      FIXTURE_FAIL_RENAME: undefined, FIXTURE_FAIL_WRITE: undefined, FIXTURE_AUTH: undefined, FIXTURE_AUTH_ERROR: undefined,
      FIXTURE_REFRESHED_TOKEN: undefined, FIXTURE_REFRESHED_MODELS: undefined, FIXTURE_EXPECT_TOKEN: undefined,
      FIXTURE_HTTP_ERROR: undefined, FIXTURE_HTTP_STATUS: undefined, FIXTURE_HTTP_BODY: undefined,
      FIXTURE_PERSIST_AUTH: undefined, FIXTURE_REAL_PI: undefined, FIXTURE_REFRESH_TOKEN: undefined,
      SPIDER_PIAI_MODELS: undefined, ...extraEnv },
  });
}
function copySyncScript(source: string, thinkingSource = readFileSync(join(root, "packages/db-core/src/thinking.ts"), "utf8")) {
  const scripts = join(fixture, "scripts");
  const core = join(fixture, "packages/db-core/src");
  mkdirSync(scripts, { recursive: true });
  mkdirSync(core, { recursive: true });
  writeFileSync(join(fixture, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(scripts, "sync-copilot-models.mjs"), source);
  writeFileSync(join(scripts, "pi-agent-dir.mjs"), readFileSync(join(root, "scripts/pi-agent-dir.mjs"), "utf8"));
  writeFileSync(join(core, "thinking.ts"), thinkingSource);
  return join(scripts, "sync-copilot-models.mjs");
}
function run(models: object[], config: object, write = true, nativeHome = false, failBackup = false) {
  writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: models }));
  writeFileSync(modelsPath, JSON.stringify(config));
  return invoke(write, nativeHome, failBackup);
}
const model = (id: string, vendor: string) => ({
  id, vendor, model_picker_enabled: true,
  capabilities: { type: "chat", supports: { adaptive_thinking: true }, limits: { max_context_window_tokens: 200000 } },
});
const config = () => ({ providers: { "github-copilot": { models: [] } } });
function saved() { return JSON.parse(readFileSync(modelsPath, "utf8")); }

describe("Copilot model sync credentials", () => {
  // Reading auth.json before refresh sends the expired token and misses the new model.
  it.each(["PATH", "--pi-root"])("refreshes expired credentials through the selected pi on %s", (selection) => {
    const selected = selection === "PATH" ? join(fixture, "pi-active") :
      installPi("pi-selected", 'export const GITHUB_COPILOT_MODELS = [{ id: "fixture-builtin" }];\n').piRoot;
    const authPath = join(fixture, ".pi/agent/auth.json");
    const stale = "fixture-expired-token";
    const fresh = "fixture-current-token";
    const refresh = "fixture-refresh-token";
    writeFileSync(authPath, JSON.stringify({ "github-copilot": {
      type: "oauth", access: stale, refresh, expires: 1, availableModelIds: ["model-old"],
    } }));
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [model("model-old", "Example"), model("model-new", "Example")] }));
    const before = config();
    writeFileSync(modelsPath, JSON.stringify(before));
    const args = selection === "PATH" ? [] : ["--pi-root", selected];
    const env = { FIXTURE_PERSIST_AUTH: "1", FIXTURE_REFRESHED_TOKEN: fresh,
      FIXTURE_REFRESHED_MODELS: JSON.stringify(["model-new"]), FIXTURE_EXPECT_TOKEN: fresh };
    const dry = invoke(false, false, false, undefined, env, args);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("model-new");
    expect(dry.stdout).not.toContain("model-old");
    expect(dry.stdout).toContain("models.json was not written");
    expect(dry.stdout).toContain("pi may have refreshed the Copilot sign-in in auth.json");
    expect(dry.stdout).not.toMatch(/dry-run \(no changes\)/i);
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(JSON.parse(readFileSync(authPath, "utf8"))["github-copilot"].availableModelIds).toEqual(["model-new"]);
    const applied = invoke(true, false, false, undefined, env, args);
    expect(applied.status, applied.stderr).toBe(0);
    expect(saved().providers["github-copilot"].models.map((entry: { id: string }) => entry.id)).toEqual(["model-new"]);
    for (const token of [stale, fresh, refresh]) expect(dry.stdout + dry.stderr + applied.stdout + applied.stderr).not.toContain(token);
  });

  // The installed SDK must actually persist its OAuth refresh before the filter is read.
  it("refreshes and persists credentials with the installed pi SDK", () => {
    const authPath = join(fixture, ".pi/agent/auth.json");
    const stale = "fixture-stale-real";
    const fresh = "fixture-fresh-real";
    const refresh = "fixture-refresh-real";
    writeFileSync(authPath, JSON.stringify({ "github-copilot": {
      type: "oauth", access: stale, refresh, expires: 1, availableModelIds: ["model-old"],
    } }));
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [model("model-new", "Example")] }));
    writeFileSync(modelsPath, JSON.stringify(config()));
    const env = { FIXTURE_PERSIST_AUTH: "1", FIXTURE_REAL_PI: "1", FIXTURE_REFRESH_TOKEN: refresh,
      FIXTURE_REFRESHED_TOKEN: fresh, FIXTURE_EXPECT_TOKEN: fresh };
    const result = invoke(true, false, false, undefined, env, ["--pi-root", join(root, "node_modules/@earendil-works/pi-coding-agent")]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(authPath, "utf8"))["github-copilot"]).toMatchObject({ access: fresh, availableModelIds: ["model-new"] });
    expect(saved().providers["github-copilot"].models.map((entry: { id: string }) => entry.id)).toEqual(["model-new"]);
    for (const token of [stale, fresh, refresh]) expect(result.stdout + result.stderr).not.toContain(token);
  });

  it("reports only models.json unchanged when a dry-run conflict follows a refresh", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", name: "Built in" }];\n');
    const authPath = join(fixture, ".pi/agent/auth.json");
    writeFileSync(authPath, JSON.stringify({ "github-copilot": {
      type: "oauth", access: "fixture-expired", refresh: "fixture-refresh", expires: 1, availableModelIds: [],
    } }));
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", name: "Shadow" }],
      modelOverrides: { "model-a": { name: "Existing" } } } } };
    writeFileSync(modelsPath, JSON.stringify(before));
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [] }));
    const result = invoke(false, false, false, undefined, { FIXTURE_PERSIST_AUTH: "1",
      FIXTURE_REFRESHED_TOKEN: "fixture-fresh", FIXTURE_REFRESHED_MODELS: "[]" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("models.json was not written");
    expect(result.stderr).not.toContain("no changes were written");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(JSON.parse(readFileSync(authPath, "utf8"))["github-copilot"].access).toBe("fixture-fresh");
  });

  // Never silently fall back to the old auth.json access token.
  it.each([
    ["load", "this is not valid JavaScript!"],
    ["exports", "export const noAuth = true;"],
    ["stored credential reader", "export class ModelRuntime { static async create() { return {}; } }"],
    ["runtime methods", "export class ModelRuntime { static async create() { return {}; } } export function readStoredCredential() {}"],
  ])("fails clearly when the selected pi lacks credential API %s", (_kind, source) => {
    const selected = installPi("pi-without-api", 'export const GITHUB_COPILOT_MODELS = [{ id: "fixture-builtin" }];\n', "0.7.3");
    writeFileSync(join(selected.piRoot, "dist/index.js"), source);
    const before = config();
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [model("model-new", "Example")] }));
    writeFileSync(modelsPath, JSON.stringify(before));
    const result = invoke(true, false, false, undefined, {}, ["--pi-root", selected.piRoot]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/pi.*(?:credential|auth).*API/i);
    expect(result.stderr).toContain("0.7.3");
    expect(result.stderr).toContain(selected.piRoot);
    expect(result.stderr).toContain("version pinned in Spider's package.json");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
  });

  it("reports an HTTP failure without echoing the response body", () => {
    const token = "fixture-sensitive-response";
    const before = config();
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [] }));
    writeFileSync(modelsPath, JSON.stringify(before));
    const result = invoke(true, false, false, undefined, { FIXTURE_HTTP_STATUS: "401", FIXTURE_HTTP_BODY: token });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("HTTP 401");
    expect(result.stdout + result.stderr).not.toContain(token);
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
  });

  it.each(["FIXTURE_AUTH_ERROR", "FIXTURE_HTTP_ERROR"])("does not disclose credentials in %s failures", (failure) => {
    const token = "fixture-sensitive-token";
    const before = config();
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [model("model-new", "Example")] }));
    writeFileSync(modelsPath, JSON.stringify(before));
    const result = invoke(true, false, false, undefined, { [failure]: `error: ${token}` });
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).not.toContain(token);
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
  });
});

describe("Copilot model sync catalog", () => {
  // Choosing a different installation moves an entry pi does not know into an ignored override.
  it("uses the catalog belonging to the pi executable on PATH", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n');
    const other = installPi("pi-inactive", 'export const GITHUB_COPILOT_MODELS = [{ id: "model-b" }];\n', "2.0.0");
    const before = { providers: { "github-copilot": { models: [
      { id: "model-a", compactAtPercent: 30 }, { id: "model-b", compactAtPercent: 60 },
    ] } } };
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [] }));
    writeFileSync(modelsPath, JSON.stringify(before));
    const result = invoke(true, false, false, undefined, { SPIDER_PIAI_MODELS: other.catalogPath });
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].models).toEqual([{ id: "model-b", compactAtPercent: 60 }]);
    expect(saved().providers["github-copilot"].modelOverrides).toEqual({ "model-a": { compactAtPercent: 30 } });
    expect(result.stdout).toContain("1.0.0");
  });

  // A stale snapshot cannot identify the installation that will read this file.
  it("refuses without writing when pi is absent from PATH", () => {
    const emptyPath = join(fixture, "empty-bin");
    mkdirSync(emptyPath);
    const before = config();
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [model("model-c", "Example")] }));
    writeFileSync(modelsPath, JSON.stringify(before));
    const result = invoke(true, false, false, undefined, { PATH: emptyPath, SPIDER_PIAI_MODELS: undefined });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--pi-root <dir>");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // An unset PATH is not a request to search the current directory.
  it("refuses an unset PATH even when the working directory contains pi", () => {
    symlinkSync(join(fakePath, "pi"), join(fixture, "pi"));
    const before = config();
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [model("model-c", "Example")] }));
    writeFileSync(modelsPath, JSON.stringify(before));
    const result = invoke(true, false, false, undefined, { PATH: undefined });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--pi-root <dir>");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // The documented override must select an installation without a pi on PATH.
  it("accepts an explicit pi root when pi is absent from PATH", () => {
    const other = installPi("pi-override", 'export const GITHUB_COPILOT_MODELS = [{ id: "model-c" }];\n', "2.0.0");
    const emptyPath = join(fixture, "empty-bin");
    mkdirSync(emptyPath);
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [] }));
    writeFileSync(modelsPath, JSON.stringify({ providers: { "github-copilot": { models: [{ id: "model-c", compactAtPercent: 70 }] } } }));
    const result = invoke(true, false, false, undefined, { PATH: emptyPath, SPIDER_PIAI_MODELS: undefined }, ["--pi-root", other.piRoot]);
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].models).toEqual([]);
    expect(saved().providers["github-copilot"].modelOverrides).toEqual({ "model-c": { compactAtPercent: 70 } });
    expect(result.stdout).toContain("2.0.0");
  });

  // Treating the keyed catalog as a snapshot adds a model already built in.
  it("recognizes built-in models in an object keyed by ID", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = { "model-a": { id: "model-a" } };\n');
    const result = run([model("model-a", "Example")], config());
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].models).toEqual([]);
    expect(result.stdout).toContain("built-in catalog:");
    expect(result.stdout).not.toContain("SNAPSHOT");
  });

  it("recognizes built-in models in an array", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n');
    const result = run([model("model-a", "Example")], config());
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].models).toEqual([]);
    expect(result.stdout).not.toContain("SNAPSHOT");
  });

  // A shadow must become a narrow override even if it is not in the live picker.
  it("previews migration and keeps the file untouched during a dry run", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = { "model-a": { id: "model-a" } };\n');
    const before = { providers: { "github-copilot": {
      models: [{ id: "model-a", compactAtPercent: 70, thinkingLevelMap: { xhigh: "max" }, contextWindow: 123 }],
      modelOverrides: { "model-a": { compactAtPercent: 70, name: "custom" } },
    } } };
    const result = run([], before, false);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("model-a");
    expect(result.stdout).toContain('"compactAtPercent":70');
    expect(result.stdout).toContain('"thinkingLevelMap":{"xhigh":"max"}');
    expect(result.stdout).toMatch(/existing override/i);
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  it("previews a thinking level added to the shared definition", () => {
    const thinkingSource = readFileSync(join(root, "packages/db-core/src/thinking.ts"), "utf8");
    const extended = thinkingSource.replace('"xhigh", "max"] as const', '"xhigh", "max", "fixturelevel"] as const');
    expect(extended).not.toBe(thinkingSource);
    const script = copySyncScript(readFileSync(join(root, "scripts/sync-copilot-models.mjs"), "utf8"), extended);
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n');
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [] }));
    writeFileSync(modelsPath, JSON.stringify({ providers: { "github-copilot": {
      models: [{ id: "model-a", thinkingLevelMap: { fixturelevel: "fixturelevel" } }],
    } } }));
    const result = invoke(false, false, false, script);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('"thinkingLevelMap":{"fixturelevel":"fixturelevel"}');
  });

  // A field supported by another pi release is unsafe if the active pi lacks it.
  it("refuses fields unsupported by the active pi installation", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n');
    const activeSchema = join(fixture, "pi-active/dist/core/model-config.js");
    mkdirSync(join(fixture, "pi-active/dist/core"), { recursive: true });
    writeFileSync(activeSchema, 'export const ModelsJsonSchemas = { modelOverride: { properties: { name: {} } } };\n');
    const other = installPi("pi-inactive", 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n', "2.0.0");
    mkdirSync(join(other.piRoot, "dist/core"), { recursive: true });
    writeFileSync(join(other.piRoot, "dist/core/model-config.js"), 'export const ModelsJsonSchemas = { modelOverride: { properties: { samplingParams: {} } } };\n');
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", samplingParams: { temperature: 0.2 } }] } } };
    const result = run([], before);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("model-a");
    expect(result.stderr).toContain("samplingParams");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // Unknown schema support must not be mistaken for support in another installation.
  it("refuses differing override fields when the active schema is unavailable", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", reasoning: true }];\n');
    rmSync(join(fixture, "pi-active/dist/core/model-config.js"), { force: true });
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", reasoning: false }] } } };
    const result = run([], before);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/override support.*(?:unavailable|verify)/i);
    expect(result.stderr).toContain("model-a");
    expect(result.stderr).toContain("reasoning");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // Supported fields such as false reasoning and model headers must survive migration.
  it("preserves supported differing fields and reports inherited limits without exposing headers", () => {
    writeFileSync(builtinPath, `export const GITHUB_COPILOT_MODELS = { "model-a": {
      id: "model-a", name: "Built in", reasoning: true, input: ["text", "image"],
      api: "current-api", baseUrl: "shared-url", contextWindow: 64000, maxTokens: 2000,
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
    } };\n`);
    const secret = "fixture-sensitive-value";
    const carried = {
      name: "Custom name", reasoning: false, input: ["text"],
      inputLimits: { images: { maxPerRequest: 2 } },
      cost: { input: 5, output: 6, cacheRead: 1, cacheWrite: 2 },
      samplingParams: { temperature: 0.2 },
      samplingParamsByThinkingLevel: { high: { temperature: 0.4 } },
      headers: { Authorization: secret }, compactAtPercent: 60,
    };
    const before = { providers: { "github-copilot": { models: [{
      id: "model-a", ...carried, api: "old-api", baseUrl: "shared-url", contextWindow: 50000, maxTokens: 1000,
    }] } } };
    const result = run([], before);
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].modelOverrides).toEqual({ "model-a": carried });
    const inherited = result.stdout.split("\n").filter(line => line.includes("model-a") && /inherit/i.test(line));
    expect(inherited).toHaveLength(1);
    for (const field of ["api", "contextWindow", "maxTokens"]) expect(inherited[0]).toContain(field);
    expect(result.stdout + result.stderr).not.toContain(secret);
    expect(result.stdout + result.stderr).not.toContain("old-api");
  });

  // An unsupported field must not vanish when any entry is migrated.
  it("refuses unsupported differing fields before any write without revealing their values", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", baseUrl: "built-in-url" }, { id: "model-b" }];\n');
    const secret = "fixture-sensitive-value";
    const before = { providers: { "github-copilot": { models: [
      { id: "model-a", baseUrl: "custom-url", arbitraryField: secret, headers: { Authorization: secret } },
      { id: "model-b", anotherField: secret, compactAtPercent: 50 },
    ] } } };
    for (const write of [false, true]) {
      const result = run([], before, write);
      expect(result.status).not.toBe(0);
      for (const name of ["model-a", "baseUrl", "arbitraryField", "model-b", "anotherField"]) {
        expect(result.stderr).toContain(name);
      }
      expect(result.stdout + result.stderr).not.toContain(secret);
      expect(result.stdout + result.stderr).not.toContain("custom-url");
      expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
      expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
    }
  });

  // A conflicting user override must be left intact, including header values.
  it("refuses conflicting carried fields and names header conflicts", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", name: "Built in", contextWindow: 64000, maxTokens: 2000 }];\n');
    const existing = { name: "Existing name", compactAtPercent: 70, compat: { custom: true },
      headers: { Authorization: "fixture-existing-header" }, contextWindow: 48000, maxTokens: 900 };
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", name: "Shadow name",
      compactAtPercent: 30, compat: { forceAdaptiveThinking: true }, headers: { Authorization: "fixture-shadow-header" },
      contextWindow: 50000, maxTokens: 1000, promptCache: { short: 300 } }],
      modelOverrides: { "model-a": existing } } } };
    const result = run([], before);
    expect(result.status).not.toBe(0);
    for (const name of ["model-a", "name", "compactAtPercent", "compat", "headers", "Authorization"]) {
      expect(result.stderr).toContain(name);
    }
    expect(result.stdout + result.stderr).not.toContain("fixture-shadow-header");
    expect(result.stdout + result.stderr).not.toContain("fixture-existing-header");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // Existing explicit limits remain in place even though shadow limits are discarded.
  it("keeps existing inherited-field overrides and reports discarded shadow fields", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", api: "current-api", contextWindow: 64000, maxTokens: 2000 }];\n');
    const existing = { api: "existing-api", contextWindow: 48000, maxTokens: 900 };
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", api: "shadow-api",
      contextWindow: 50000, maxTokens: 1000, promptCache: { short: 300 } }],
      modelOverrides: { "model-a": existing } } } };
    const result = run([], before);
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].modelOverrides["model-a"]).toEqual({ ...existing, promptCache: { short: 300 } });
    const lines = result.stdout.split("\n").filter(line => line.includes("model-a") && /inherit/i.test(line));
    expect(lines).toHaveLength(1);
    for (const field of ["api", "contextWindow", "maxTokens"]) expect(lines[0]).toContain(field);
    expect(result.stdout + result.stderr).not.toContain("shadow-api");
    expect(result.stdout + result.stderr).not.toContain("existing-api");
  });

  // Pi gives a model entry's headers precedence even when they equal the built-in.
  it("refuses an existing header conflict when the shadow matches the built-in", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", headers: { "X-Mode": "shared" } }];\n');
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", headers: { "X-Mode": "shared" } }],
      modelOverrides: { "model-a": { headers: { "X-Mode": "fixture-existing-header" } } } } } };
    const result = run([], before);
    expect(result.status).not.toBe(0);
    for (const name of ["model-a", "headers", "X-Mode"]) expect(result.stderr).toContain(name);
    expect(result.stdout + result.stderr).not.toContain("fixture-existing-header");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // Extra existing headers do not conflict when every shadow header is preserved.
  it("keeps existing headers when they already cover the shadow values", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n');
    const existing = { headers: { "X-A": "same", "X-B": "extra" } };
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", headers: { "X-A": "same" } }],
      modelOverrides: { "model-a": existing } } } };
    const result = run([], before);
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].modelOverrides["model-a"]).toEqual(existing);
    expect(saved().providers["github-copilot"].models).toEqual([]);
  });

  // Provider headers outrank built-in headers after the shadow is removed.
  it("refuses equal shadow headers that conflict with provider headers", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", headers: { "X-Mode": "fixture-builtin" } }];\n');
    const before = { providers: { "github-copilot": { headers: { "X-Mode": "fixture-provider" },
      models: [{ id: "model-a", headers: { "X-Mode": "fixture-builtin" } }] } } };
    const result = run([], before);
    expect(result.status).not.toBe(0);
    for (const name of ["model-a", "headers", "X-Mode"]) expect(result.stderr).toContain(name);
    expect(result.stdout + result.stderr).not.toContain("fixture-builtin");
    expect(result.stdout + result.stderr).not.toContain("fixture-provider");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // A model entry's base URL wins over a different provider URL before migration.
  it("refuses an equal shadow base URL that conflicts with the provider URL", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", baseUrl: "https://builtin.invalid" }];\n');
    const before = { providers: { "github-copilot": { baseUrl: "https://provider.invalid/fixture-private",
      models: [{ id: "model-a", baseUrl: "https://builtin.invalid" }] } } };
    const result = run([], before);
    expect(result.status).not.toBe(0);
    for (const name of ["model-a", "baseUrl", "provider"]) expect(result.stderr).toContain(name);
    expect(result.stdout + result.stderr).not.toContain("fixture-private");
    expect(result.stdout + result.stderr).not.toContain("builtin.invalid");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // Provider compatibility also changes merge order when the shadow is removed.
  it("refuses equal shadow compatibility that conflicts with provider compatibility", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", compat: { supportsStore: true } }];\n');
    const before = { providers: { "github-copilot": { compat: { supportsStore: false },
      models: [{ id: "model-a", compat: { supportsStore: true } }] } } };
    const result = run([], before);
    expect(result.status).not.toBe(0);
    for (const name of ["model-a", "compat", "supportsStore"]) expect(result.stderr).toContain(name);
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // Pi merges the routing compatibility maps by their nested keys.
  it("identifies a nested provider compatibility key that would change", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", compat: { openRouterRouting: { order: ["a"] } } }];\n');
    const before = { providers: { "github-copilot": { compat: { openRouterRouting: { order: ["b"] } },
      models: [{ id: "model-a", compat: { openRouterRouting: { order: ["a"] } } }] } } };
    const result = run([], before);
    expect(result.status).not.toBe(0);
    for (const name of ["model-a", "compat", "openRouterRouting", "order"]) expect(result.stderr).toContain(name);
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // An existing override can already mask a provider setting on both sides.
  it("allows equal shadow fields when existing overrides preserve their effective values", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", headers: { "X-Mode": "same" }, compat: { supportsStore: true } }];\n');
    const existing = { headers: { "X-Mode": "same" }, compat: { supportsStore: false } };
    const before = { providers: { "github-copilot": { headers: { "X-Mode": "provider" }, compat: { supportsStore: false },
      models: [{ id: "model-a", headers: { "X-Mode": "same" }, compat: { supportsStore: true } }],
      modelOverrides: { "model-a": existing } } } };
    const result = run([], before);
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].modelOverrides["model-a"]).toEqual(existing);
  });

  // Copying all model fields, dropping thinking or overwriting hand tuning changes behavior.
  it("backs up migrations, drops equal fields, and preserves existing overrides", () => {
    writeFileSync(builtinPath, `export const GITHUB_COPILOT_MODELS = {
      "model-a": { id: "model-a", name: "old", baseUrl: "example", headers: { a: "b" }, input: ["text"], reasoning: true, cost: { input: 5 }, promptCache: { short: 60 }, thinkingLevelMap: { xhigh: "high" }, compat: { forceAdaptiveThinking: false } },
      "model-b": { id: "model-b", promptCache: { long: 10, short: 5 }, compat: { forceAdaptiveThinking: true } },
      "model-e": { id: "model-e", compat: { forceAdaptiveThinking: false } }
    };\n`);
    const before = { providers: {
      "github-copilot": {
        extra: "keep",
        models: [
          { id: "model-a", name: "old", api: "example", baseUrl: "example", headers: { a: "b" }, input: ["text"], contextWindow: 123, maxTokens: 45, reasoning: true, cost: { input: 5 }, compactAtPercent: 70, promptCache: { short: 300 }, thinkingLevelMap: { minimal: "low", xhigh: "max" }, compat: { custom: true } },
          { id: "model-b", promptCache: { short: 5, long: 10 }, compat: { forceAdaptiveThinking: true } },
          { id: "model-e", compat: { forceAdaptiveThinking: true } },
          { id: "model-c", contextWindow: 100 },
        ],
        modelOverrides: { "model-a": { compactAtPercent: 70, name: "custom", compat: { custom: true } }, "model-d": { name: "keep" } },
      },
      other: { models: [{ id: "model-a", contextWindow: 5 }] },
    } };
    const result = run([], before);
    expect(result.status, result.stderr).toBe(0);
    const after = saved();
    expect(after.providers.other).toEqual(before.providers.other);
    expect(after.providers["github-copilot"].extra).toBe("keep");
    expect(after.providers["github-copilot"].models).toEqual([{ id: "model-c", contextWindow: 100 }]);
    expect(after.providers["github-copilot"].modelOverrides).toEqual({
      "model-a": { compactAtPercent: 70, name: "custom", compat: { custom: true }, promptCache: { short: 300 }, thinkingLevelMap: { minimal: "low", xhigh: "max" } },
      "model-b": {},
      "model-e": { compat: { forceAdaptiveThinking: true } },
      "model-d": { name: "keep" },
    });
    const backups = readdirSync(join(fixture, ".pi/agent")).filter(name => /^models\.json\.bak-\d+$/.test(name));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(fixture, ".pi/agent", backups[0]), "utf8")).toBe(JSON.stringify(before));
    const once = readFileSync(modelsPath, "utf8");
    const mtime = statSync(modelsPath).mtimeMs;
    const again = invoke();
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toMatch(/0 to add/);
    expect(again.stdout).toMatch(/0 to migrate/);
    expect(readFileSync(modelsPath, "utf8")).toBe(once);
    expect(statSync(modelsPath).mtimeMs).toBe(mtime);
    expect(readdirSync(join(fixture, ".pi/agent")).filter(name => name.startsWith("models.json.bak-"))).toEqual(backups);
  });

  it("adds new models in the same write as a migration", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n');
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", compactAtPercent: 30 }] } } };
    const result = run([model("model-b", "Example")], before);
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].models.map((entry: { id: string }) => entry.id)).toEqual(["model-b"]);
    expect(saved().providers["github-copilot"].modelOverrides).toEqual({ "model-a": { compactAtPercent: 30 } });
    const backup = readdirSync(join(fixture, ".pi/agent")).find(name => name.startsWith("models.json.bak-"));
    expect(backup).toBeDefined();
    expect(readFileSync(join(fixture, ".pi/agent", backup!), "utf8")).toBe(JSON.stringify(before));
  });

  // Duplicate IDs are ambiguous even when neither entry shadows a built-in.
  it.each(["model-a", "model-c"])("refuses duplicate ID %s and names both positions", (id) => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n');
    const before = { providers: { "github-copilot": { models: [
      { id, compactAtPercent: 30 }, { id: "model-b" }, { id, promptCache: { short: 60 } },
    ] } } };
    for (const write of [false, true]) {
      const result = run([model("model-new", "Example")], before, write);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(id);
      expect(result.stderr).toContain("models[0]");
      expect(result.stderr).toContain("models[2]");
      expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
      expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
    }
  });

  // JSON accepted by pi but not JSON.parse must not be rewritten or echoed.
  it.each([
    ["comments", '// fixture-private-sentinel\n{"providers":{}}'],
    ["invalid syntax", '{"providers":{}, "marker":"fixture-private-sentinel",}'],
  ])("refuses models.json with %s and gives safe migration advice", (_kind, source) => {
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [model("model-c", "Example")] }));
    writeFileSync(modelsPath, source);
    const result = invoke();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(modelsPath);
    expect(result.stderr).toMatch(/remove comments/i);
    expect(result.stderr).toMatch(/migrate.*hand/i);
    expect(result.stdout + result.stderr).not.toContain("fixture-private-sentinel");
    expect(readFileSync(modelsPath, "utf8")).toBe(source);
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // A failed partial write must not truncate the original configuration.
  it("keeps the original and its mode when the replacement write fails", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n');
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", compactAtPercent: 30 }] } } };
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [] }));
    writeFileSync(modelsPath, JSON.stringify(before));
    chmodSync(modelsPath, 0o764);
    const result = invoke(true, false, false, undefined, { FIXTURE_FAIL_WRITE: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("fixture write failed");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(statSync(modelsPath).mode & 0o777).toBe(0o764);
    const files = readdirSync(join(fixture, ".pi/agent"));
    expect(files.filter(name => name.startsWith("models.json.bak-"))).toHaveLength(1);
    expect(files.filter(name => name.startsWith("models.json.tmp-"))).toEqual([]);
  });

  // A failed rename happens after the backup and leaves the original intact.
  it("keeps the original when rename fails and preserves mode on retry", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n');
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", compactAtPercent: 30 }] } } };
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [] }));
    writeFileSync(modelsPath, JSON.stringify(before));
    chmodSync(modelsPath, 0o764);
    const result = invoke(true, false, false, undefined, { FIXTURE_FAIL_RENAME: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("fixture rename failed");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(statSync(modelsPath).mode & 0o777).toBe(0o764);
    const files = readdirSync(join(fixture, ".pi/agent"));
    const backups = files.filter(name => name.startsWith("models.json.bak-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(fixture, ".pi/agent", backups[0]), "utf8")).toBe(JSON.stringify(before));
    expect(files.filter(name => name.startsWith("models.json.tmp-"))).toEqual([]);
    const retry = invoke();
    expect(retry.status, retry.stderr).toBe(0);
    expect(saved().providers["github-copilot"].modelOverrides).toEqual({ "model-a": { compactAtPercent: 30 } });
    expect(statSync(modelsPath).mode & 0o777).toBe(0o764);
  });

  // A failed backup must abort before either a migration or an addition is written.
  it("does not write any changes if the backup fails", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a" }];\n');
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", compactAtPercent: 30 }] } } };
    const result = run([model("model-b", "Example")], before, true, false, true);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("fixture backup failed");
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // Even an ID in the stale snapshot is not proof that the real catalog has it.
  it("does not migrate a snapshot-listed entry when the real catalog is unavailable", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = {};\n');
    const source = readFileSync(join(root, "scripts/sync-copilot-models.mjs"), "utf8");
    const synthetic = source.replace(/const BUILTIN_SNAPSHOT = new Set\(\[[\s\S]*?\]\);/, 'const BUILTIN_SNAPSHOT = new Set(["model-a"]);');
    expect(synthetic).not.toBe(source);
    const script = copySyncScript(synthetic);
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: [] }));
    const before = { providers: { "github-copilot": { models: [{ id: "model-a", compactAtPercent: 30 }] } } };
    writeFileSync(modelsPath, JSON.stringify(before));
    const result = invoke(true, false, false, script);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/snapshot.*migration skipped/i);
    expect(result.stdout).toMatch(/0 to migrate/);
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });

  // A dated snapshot cannot identify safe migrations, but additions still work.
  it("does not migrate on snapshot fallback and still adds missing models", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = {};\n');
    const entry = { id: "model-a", compactAtPercent: 30 };
    const result = run([model("model-b", "Example")], { providers: { "github-copilot": { models: [entry] } } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/snapshot/i);
    expect(result.stderr).toMatch(/migrat/i);
    expect(saved().providers["github-copilot"].models[0]).toEqual(entry);
    expect(saved().providers["github-copilot"].models[1].id).toBe("model-b");
    expect(saved().providers["github-copilot"].modelOverrides).toBeUndefined();
    expect(readdirSync(join(fixture, ".pi/agent")).filter(name => name.startsWith("models.json.bak-"))).toEqual([]);
  });
});

describe("Copilot model sync thinking levels", () => {
  function advertised(id: string, effort: unknown, vendor = "Example") {
    const entry = model(id, vendor);
    return { ...entry, capabilities: { ...entry.capabilities, supports: { reasoning_effort: effort } } };
  }
  const lowToMax = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: "max" };
  const justHigh = { off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null };

  it("rejects conflicting catalog duplicates without writing any models", () => {
    const before = config();
    const result = run([advertised("model-new", ["high"]), advertised("model-new", ["max"])], before);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/duplicate.*model-new/i);
    expect(saved()).toEqual(before);
  });

  it("preserves override-only models outside the fallback snapshot", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = {};\n');
    const before = { providers: { "github-copilot": { modelOverrides: { "model-new": { thinkingLevelMap: justHigh } } } } };
    const result = run([advertised("model-new", ["max"])], before);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/snapshot/i);
    expect(saved()).toEqual(before);
  });

  it("adds only the advertised efforts, with max distinct from xhigh and none mapped to off", () => {
    const result = run([
      advertised("claude-fixture", ["low", "medium", "high", "max"], "Anthropic"),
      advertised("gpt-fixture", ["none", "minimal", "xhigh"], "OpenAI"),
      advertised("off-fixture", ["none"]),
    ], config());
    expect(result.status, result.stderr).toBe(0);
    const entries = saved().providers["github-copilot"].models;
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ id: "claude-fixture", reasoning: true });
    expect(entries[0].thinkingLevelMap).toEqual(lowToMax);
    expect(getSupportedThinkingLevels(entries[0])).toEqual(["low", "medium", "high", "max"]);
    expect(entries[1]).toMatchObject({ id: "gpt-fixture", reasoning: true });
    expect(entries[1].thinkingLevelMap).toEqual({ off: "none", minimal: "minimal", low: null, medium: null, high: null, xhigh: "xhigh", max: null });
    expect(entries[2]).toMatchObject({ id: "off-fixture", reasoning: true });
    expect(entries[2].thinkingLevelMap).toEqual({ off: "none", minimal: null, low: null, medium: null, high: null, xhigh: null, max: null });
  });

  it("updates thinking on custom entries and the overrides Pi applies on top without changing other settings", () => {
    const entry = { id: "model-custom", reasoning: false, thinkingLevelMap: { minimal: "low", xhigh: "max" }, promptCache: { short: 42 } };
    const overridden = { id: "model-overridden", name: "Custom model" };
    const override = { reasoning: false, thinkingLevelMap: { xhigh: "max" }, compactAtPercent: 70 };
    const other = { models: [{ id: "model-custom", reasoning: false }] };
    const before = { providers: { "github-copilot": { models: [entry, overridden], modelOverrides: { "model-overridden": override } }, other } };
    const result = run([advertised(entry.id, ["high"]), advertised(overridden.id, ["high"])], before);
    expect(result.status, result.stderr).toBe(0);
    const after = saved();
    expect(after.providers.other).toEqual(other);
    const gh = after.providers["github-copilot"];
    expect(gh.models[0]).toEqual({ ...entry, reasoning: true, thinkingLevelMap: justHigh });
    expect(gh.models[1].name).toBe(overridden.name);
    expect(gh.modelOverrides[overridden.id].compactAtPercent).toBe(70);
    // Pi merges the override into the model after loading the custom entry.
    expect(gh.modelOverrides[overridden.id].reasoning ?? gh.models[1].reasoning).toBe(true);
    expect({ ...gh.models[1].thinkingLevelMap, ...gh.modelOverrides[overridden.id].thinkingLevelMap }).toEqual(justHigh);
  });

  it("updates native overrides with a backup and does not rewrite on a second sync", () => {
    writeFileSync(builtinPath, `export const GITHUB_COPILOT_MODELS = [
      { id: "model-native", reasoning: true, thinkingLevelMap: { xhigh: "max" } },
      { id: "model-overridden", reasoning: false, thinkingLevelMap: { off: "none", xhigh: "xhigh" } },
    ];\n`);
    const agent = join(fixture, ".pi/agent");
    const before = { providers: { "github-copilot": {
      modelOverrides: { "model-overridden": { reasoning: false, thinkingLevelMap: { minimal: "low" }, compactAtPercent: 70 } },
    } } };
    const dry = run([advertised("model-native", ["low", "medium", "high", "max"]), advertised("model-overridden", ["high"])], before, false);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("model-native");
    expect(dry.stdout).toContain('"max":"max"');
    const dryAgain = invoke(false);
    expect(dryAgain.status, dryAgain.stderr).toBe(0);
    expect(dryAgain.stdout).toBe(dry.stdout);
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(agent)).toEqual(["models.json"]);

    const result = invoke();
    expect(result.status, result.stderr).toBe(0);
    const gh = saved().providers["github-copilot"];
    expect(gh.models ?? []).toEqual([]);
    expect(gh.modelOverrides["model-native"].thinkingLevelMap).toEqual(lowToMax);
    expect(gh.modelOverrides["model-overridden"]).toEqual({ reasoning: true, thinkingLevelMap: justHigh, compactAtPercent: 70 });
    const backups = readdirSync(agent).filter(name => name.startsWith("models.json.bak-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(agent, backups[0]), "utf8")).toBe(JSON.stringify(before));
    const once = readFileSync(modelsPath, "utf8");
    const mtime = statSync(modelsPath).mtimeMs;

    const again = invoke();
    expect(again.status, again.stderr).toBe(0);
    expect(readFileSync(modelsPath, "utf8")).toBe(once);
    expect(statSync(modelsPath).mtimeMs).toBe(mtime);
    expect(readdirSync(agent).filter(name => name.startsWith("models.json.bak-"))).toEqual(backups);
  });

  it("migrates a shadow and resolves stale thinking conflicts using the advertised list", () => {
    writeFileSync(builtinPath, 'export const GITHUB_COPILOT_MODELS = [{ id: "model-a", reasoning: false }];\n');
    const before = { providers: { "github-copilot": {
      models: [{ id: "model-a", reasoning: true, thinkingLevelMap: { xhigh: "max" }, compactAtPercent: 30 }],
      modelOverrides: { "model-a": { reasoning: false, thinkingLevelMap: { minimal: "low" }, name: "Keep" } },
    } } };
    const result = run([advertised("model-a", ["high"])], before);
    expect(result.status, result.stderr).toBe(0);
    const gh = saved().providers["github-copilot"];
    expect(gh.models).toEqual([]);
    expect(gh.modelOverrides).toEqual({ "model-a": { name: "Keep", compactAtPercent: 30, reasoning: true, thinkingLevelMap: justHigh } });
  });

  it("does not infer thinking from missing, empty, malformed, or unrecognized efforts", () => {
    const models = [
      advertised("model-absent", undefined), advertised("model-empty", []), advertised("model-malformed", "max"),
      advertised("model-unknown", ["max", "future"]), advertised("model-invalid", ["max", null]),
    ];
    const entries = models.map(({ id }) => ({ id, reasoning: false, thinkingLevelMap: { xhigh: "max" } }));
    const before = { providers: { "github-copilot": { models: entries } } };
    const result = run([...models, advertised("model-new", ["max", "future"])], before);
    expect(result.status, result.stderr).toBe(0);
    const gh = saved().providers["github-copilot"];
    expect(gh.models.slice(0, entries.length)).toEqual(entries);
    expect(gh.models.at(-1)).toMatchObject({ id: "model-new", reasoning: false });
    expect(gh.models.at(-1)).not.toHaveProperty("thinkingLevelMap");
  });

  it("leaves disabled, non-chat, and unavailable catalog entries untouched", () => {
    const chat = advertised("model-disabled", ["max"]);
    const catalog = [
      { ...chat, model_picker_enabled: false },
      { ...chat, id: "model-classifier", capabilities: { ...chat.capabilities, type: "classifier" } },
      advertised("model-unavailable", ["max"]),
    ];
    const before = { providers: { "github-copilot": { models: catalog.map(({ id }) => ({ id, thinkingLevelMap: { xhigh: "max" } })) } } };
    writeFileSync(join(fixture, "catalog.json"), JSON.stringify({ data: catalog }));
    writeFileSync(modelsPath, JSON.stringify(before));
    const result = invoke(true, false, false, undefined, { FIXTURE_AUTH: JSON.stringify({
      type: "oauth", access: "fixture", expires: Date.now() + 3600000, availableModelIds: ["model-disabled", "model-classifier"],
    }) });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
    expect(readdirSync(join(fixture, ".pi/agent"))).toEqual(["models.json"]);
  });
});

describe("Copilot model sync cache metadata", () => {
  // Removing cache synthesis must stop the newly added Claude from being warmable.
  it("declares the short cache lifetime on a newly added Claude model", () => {
    const result = run([model("claude-fixture", "Anthropic")], config());
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].models[0]).toMatchObject({
      id: "claude-fixture", api: "anthropic-messages", promptCache: { short: 300 },
    });
  });

  it("uses fixture HOME without a homedir monkeypatch", () => {
    const result = run([model("claude-fixture", "Anthropic")], config(), true, true);
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].models[0]).toMatchObject({
      id: "claude-fixture", promptCache: { short: 300 },
    });
  });

  it("never updates existing models or overrides while adding a new Claude", () => {
    const existing = [
      { id: "claude-existing", api: "anthropic-messages", custom: "keep" },
      { id: "claude-cached", promptCache: { short: 42, long: 3600 } },
    ];
    const overrides = { "claude-override": { promptCache: { short: 17 } }, "claude-uncached-override": { name: "keep" } };
    const result = run([
      ...["claude-existing", "claude-cached", "claude-override", "claude-uncached-override", "claude-new"].map(id => model(id, "Anthropic")),
    ], { providers: { "github-copilot": { models: existing, modelOverrides: overrides } } });
    expect(result.status, result.stderr).toBe(0);
    const gh = saved().providers["github-copilot"];
    expect(gh.models.slice(0, 2)).toEqual(existing);
    expect(gh.modelOverrides).toEqual(overrides);
    expect(gh.models).toHaveLength(3);
    expect(gh.models[2].promptCache).toEqual({ short: 300 });
  });

  it.each([
    ["gpt-fixture", "OpenAI"], ["gemini-fixture", "Google"],
    ["other-fixture", "Anthropic"], ["claude-other-api", "OpenAI"],
  ])("does not declare cache metadata for %s from %s", (id, vendor) => {
    const result = run([model(id, vendor)], config());
    expect(result.status, result.stderr).toBe(0);
    expect(saved().providers["github-copilot"].models[0]).not.toHaveProperty("promptCache");
  });

  it("does not write models.json during a dry run", () => {
    const before = config();
    const result = run([model("claude-fixture", "Anthropic")], before, false);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(modelsPath, "utf8")).toBe(JSON.stringify(before));
  });
});
