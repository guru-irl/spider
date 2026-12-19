import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { testScratchPath } from "./testutil.js";
import { herdrPackageAssets } from "../../../../scripts/test-herdr-package-assets.js";
import roamEntries from "../../../../scripts/roam-entries.json" with { type: "json" };

const root = resolve(import.meta.dirname, "../../../..");
const skillDirs = ["packages/superpowers/skills", "packages/pstack/skills", "packages/intercom/skills", "skills/setup-spider", "packages/superpowers/spider-skills"];
function skillFiles(): string[] {
  return skillDirs.flatMap(dir => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .filter(file => file === "SKILL.md" || file.endsWith("/SKILL.md"))
    .map(file => `${dir}/${file}`));
}

describe("npm skill packaging", () => {
  it("advertises all bundled skill directories to pi", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(manifest.pi.skills).toEqual(expect.arrayContaining(skillDirs.map(dir => `./${dir}`)));
  });

  it("packs every bundled SKILL.md and the pstack license", () => {
    const cache = testScratchPath(`npm-pack-${crypto.randomUUID()}`);
    mkdirSync(cache, { recursive: true });
    const output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: root,
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`, npm_config_cache: cache, npm_config_update_notifier: "false" },
    });
    const files = JSON.parse(output)[0].files.map((file: { path: string }) => file.path) as string[];
    expect(skillFiles().length).toBeGreaterThanOrEqual(46);
    const writingGuides = ["discovery.md", "flowcharts.md", "bulletproofing.md"].map(file => `packages/superpowers/skills/writing-skills/references/${file}`);
    expect([...skillFiles(), ...writingGuides, "packages/pstack/LICENSE"].filter(file => !files.includes(file))).toEqual([]);
    expect(herdrPackageAssets.filter(file => !files.includes(file))).toEqual([]);
  });
});

describe("release tarball check", () => {
  const base = ["dist/intercom/broker.mjs", "packages/intercom/LICENSE", "packages/intercom/ORIGIN.md", "scripts/intercom-switchover.mjs", "dist/extension.js", "dist/extension.js.ready", "dist/dashboard/index.html", "dist/dashboard/assets/index-abcdefgh.js", "dist/dashboard/assets/index-abcdefgh.css", ...Object.keys(roamEntries).map(mode => `dist/roam/${mode}.mjs`), "packages/herdr/assets/shared/presentations.js", "scripts/link.mjs", "scripts/dev-link.mjs", "scripts/link-roam.mjs", "scripts/extension-shim.mjs", "scripts/package-extension.ts", "scripts/pi-agent-dir.mjs", "README.md", "LICENSE", "NOTICE.md", "packages/context/LICENSE", "packages/pstack/LICENSE", ...herdrPackageAssets];
  function check(files: string[]) {
    const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    const code = workflow.match(/npm pack --json --ignore-scripts \| node -e "([\s\S]*?)"\n/)?.[1];
    if (!code) throw new Error("release tarball verifier not found");
    return spawnSync(process.execPath, ["-e", code], {
      cwd: root, encoding: "utf8", input: JSON.stringify([{ files: files.map(path => ({ path })) }]),
    });
  }
  it("accepts extension/dashboard artifacts plus every bundled skill", () => {
    const result = check([...base, ...skillFiles()]);
    expect(result.status, result.stderr).toBe(0);
  });
  it.each(["scripts/package-extension.ts", "packages/herdr/assets/shared/presentations.js", "dist/roam/cli-main.mjs", "dist/roam/intercom-helper.mjs", "dist/intercom/broker.mjs", "packages/intercom/LICENSE", "packages/intercom/skills/pi-intercom/SKILL.md", "skills/setup-spider/SKILL.md", "packages/superpowers/skills/using-superpowers/SKILL.md", "packages/pstack/skills/how/SKILL.md", "packages/superpowers/spider-skills/security-review/SKILL.md", "packages/pstack/LICENSE", "NOTICE.md", "packages/context/LICENSE", "dist/extension.js", "dist/extension.js.ready", "dist/dashboard/assets/index-abcdefgh.css"])("rejects a tarball missing %s", missing => {
    const result = check([...base, ...skillFiles()].filter(file => file !== missing));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(missing.endsWith(".css") ? "dashboard JS/CSS missing" : missing);
  });
  it.each(herdrPackageAssets)("rejects exactly the missing Herdr asset %s", missing => {
    const result = check([...base, ...skillFiles()].filter(file => file !== missing));
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(`::error::missing from tarball: ${missing}`);
  });
  it.each(["dist/dashboard/assets/index-abcdefgh.js.map", "dist/dashboard/states.html"])("still rejects development artifact %s", extra => {
    const result = check([...base, ...skillFiles(), extra]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("development dashboard files");
  });
});
