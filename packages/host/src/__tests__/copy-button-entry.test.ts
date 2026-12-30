import { afterEach, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PACKED_ENTRIES, verifyPackedRoot } from "../../../herdr/e2e/harness/pack.js";
import { RELEASE_ENTRIES } from "../../../roam/src/release-request.js";
import { pathToFileURL } from "node:url";
import { paths } from "@spider/db-core";
import { stageSqliteDependencies } from "../../../db-core/src/__tests__/fixtures/sqlite-test-package";

const require = createRequire(import.meta.url);
const { extensionShim } = require("../../../../scripts/extension-shim.mjs");
const root = join(paths.scratch("worktree", process.cwd()), "copy-button-entry-tests");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("ships the generated package bridge as the pi extension entry", () => {
  const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  expect(manifest.pi.extensions).toEqual(["./scripts/package-extension.ts"]);
  expect(manifest.files).toContain("scripts/package-extension.ts");
  expect(readFileSync(resolve("scripts/package-extension.ts"), "utf8")).toBe(extensionShim(undefined));
});

it("loads the built package without neighboring Pi packages in parent and child mode", () => {
  // CI's TMPDIR is inside the checkout, where Node would find its Pi packages.
  const { TMPDIR: _tmpdir, TMP: _tmp, TEMP: _temp, ...systemEnv } = process.env;
  const systemTmp = execFileSync(process.execPath, ["-p", "require('node:os').tmpdir()"], { env: systemEnv, encoding: "utf8" }).trim();
  const dir = mkdtempSync(join(systemTmp, "spider-package-")); dirs.push(dir);
  const scope = join(dir, "npm/node_modules/@guru-irl"), pkg = join(scope, "spider"), agent = join(dir, "agent");
  mkdirSync(scope, { recursive: true }); mkdirSync(agent);
  const packed = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir], {
    cwd: process.cwd(), encoding: "utf8", timeout: 30000,
    env: { ...process.env, HOME: dir, npm_config_cache: join(dir, "cache"), npm_config_offline: "true" },
  }));
  execFileSync("tar", ["-xzf", join(dir, packed[0].filename), "-C", scope], { timeout: 30000 });
  renameSync(join(scope, "package"), pkg);
  stageSqliteDependencies(join(dir, "npm/node_modules"));
  const fromPackage = createRequire(join(pkg, "package.json"));
  for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"]) {
    expect(() => fromPackage.resolve(name)).toThrow();
  }
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [pkg] }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PI_|SPIDER_|HC_|VITEST$|XDG_RUNTIME_DIR$|NODE_PATH$|NODE_OPTIONS$)/.test(key)));
  for (const child of [false, true]) {
    const result = spawnSync(process.execPath, [resolve("scripts/release/smoke.mjs")], {
      cwd: dir, encoding: "utf8", timeout: 30000,
      env: { ...env, HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"),
        XDG_CACHE_HOME: join(dir, "cache"), PI_CODING_AGENT_DIR: agent, SPIDER_GLOBAL_ROOT: join(dir, "global"), CI: "true",
        ...(child ? { PI_SUBAGENT_CHILD: "1" } : {}) },
    });
    expect(result.stderr, result.stderr).toBe("");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`LOADED ok (${child ? "child" : "parent"})`);
  }
});

it("requires the package bridge in provisioned releases", () => {
  expect(RELEASE_ENTRIES).toContain("scripts/package-extension.ts");
});

it("validates staged packages and exposes the pi-facing bridge separately from the bundle", () => {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "stage-")); dirs.push(dir);
  for (const name of new Set([...PACKED_ENTRIES, "scripts/package-extension.ts"])) {
    const file = join(dir, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "fixture");
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ files: ["scripts/package-extension.ts"], pi: { extensions: ["./scripts/package-extension.ts"] } }));
  const packed = verifyPackedRoot(dir);
  expect(packed.extension).toBe(join(dir, "dist/extension.js"));
  expect(packed.extensionEntry).toBe(join(dir, "scripts/package-extension.ts"));
});

it.each(["package", "linked", "staged package"])("passes pi's actual bundled classes through the %s entry", kind => {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "case-")); dirs.push(dir);
  const install = kind === "staged package" ? join(dir, "spider-releases", "a".repeat(64)) : dir;
  const pkg = kind === "staged package" ? join(install, "node_modules", "@guru-irl", "spider") : dir;
  mkdirSync(join(pkg, "scripts"), { recursive: true }); mkdirSync(join(pkg, "dist"));
  const bundle = join(pkg, "dist/extension.js");
  const banner = "SPIDER_BUILD_ID=aaaaaaa@2026-01-01T00:00:00.000Z v0.1.0\n";
  writeFileSync(join(pkg, "package.json"), '{"type":"module"}');
  writeFileSync(bundle, `// ${banner}export default (_pi, ports) => ports;\n`);
  writeFileSync(`${bundle}.ready`, banner);
  stageSqliteDependencies(join(install, "node_modules"));
  const entry = join(pkg, "scripts", kind === "linked" ? "entry.ts" : "package-extension.ts");
  writeFileSync(entry, kind === "linked" ? extensionShim(bundle) : readFileSync(resolve("scripts/package-extension.ts"), "utf8"));
  const chunks = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks");
  const one = (prefix: string) => {
    const found = readdirSync(chunks).filter(name => name.startsWith(prefix) && name.endsWith(".js"));
    expect(found).toHaveLength(1);
    return pathToFileURL(join(chunks, found[0])).href;
  };
  const loader = one("jiti-static-loader-");
  const virtual = one("virtual-modules-");
  const script = `
    import { createJiti } from ${JSON.stringify(loader)};
    import { VIRTUAL_MODULES } from ${JSON.stringify(virtual)};
    const load = createJiti(import.meta.url, { moduleCache: false, virtualModules: VIRTUAL_MODULES, tryNative: false });
    const factory = await load.import(${JSON.stringify(entry)}, { default: true });
    const result = await factory({ on: () => () => {} });
    if (${kind === "staged package"} && process.platform === 'linux') {
      const pin = process[Symbol.for('spider.sqlite-native-pin.v1')]?.box;
      if (pin?.release !== ${JSON.stringify(pkg)} || pin?.digest !== 'a'.repeat(64)) throw new Error('staged package was not pinned');
    }
    const pi = VIRTUAL_MODULES['@earendil-works/pi-coding-agent'];
    const tui = VIRTUAL_MODULES['@earendil-works/pi-tui'];
    if (result?.copyButtons?.host?.AssistantMessageComponent !== pi.AssistantMessageComponent ||
        result?.copyButtons?.host?.ToolExecutionComponent !== pi.ToolExecutionComponent ||
        result?.copyButtons?.host?.Markdown !== tui.Markdown || result?.copyButtons?.host?.Spacer !== tui.Spacer ||
        result?.copyButtons?.copy !== pi.copyToClipboard) {
      throw new Error('bridge did not pass host classes and clipboard');
    }
    const classes = result?.runView?.components;
    for (const [module, names] of [[pi, ['AssistantMessageComponent', 'ToolExecutionComponent', 'UserMessageComponent', 'CustomEditor']],
        [tui, ['Container', 'Editor', 'Box', 'Spacer', 'Text', 'TruncatedText']]]) {
      for (const name of names) if (classes?.[name] !== module[name]) throw new Error('bridge did not pass host ' + name);
    }
    const id = s => s;
    const theme = Object.fromEntries(['heading','link','linkUrl','code','codeBlock','codeBlockBorder','quote','quoteBorder','hr','listBullet','bold','italic','strikethrough','underline'].map(k => [k, id]));
    const assistant = new pi.AssistantMessageComponent(undefined, false, theme, undefined, 0);
    assistant.updateContent({ role: 'assistant', content: [{ type: 'text', text: 'Hello' }], stopReason: 'stop' }, false);
    if (!assistant.contentContainer.children.some(child => child instanceof result.copyButtons.host.Markdown)) {
      throw new Error('pi renderer did not construct the injected Markdown class');
    }
  `;
  const probe = join(dir, "probe.mjs");
  writeFileSync(probe, script);
  expect(() => execFileSync(process.execPath, [probe], { cwd: dir, stdio: "pipe", env: { HOME: dir, PI_CODING_AGENT_DIR: join(dir, "agent"), SPIDER_GLOBAL_ROOT: join(dir, "global") } })).not.toThrow();
});
