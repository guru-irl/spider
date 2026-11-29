import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Absolute path to the packaged baseline skills dir. Resolves correctly from BOTH
 * layouts: dev/test (`src/skills-dir.ts` → `../skills`) and the shipped esbuild
 * bundle (`dist/extension.js` → `../packages/superpowers/skills`). We probe for
 * `using-superpowers/SKILL.md` to pick the real one; falls back to the dev path.
 */
export function baselineSkillsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "skills"), // dev: packages/superpowers/src → package root
    path.resolve(here, "..", "packages", "superpowers", "skills"), // bundle: <root>/dist → <root>
  ];
  for (const c of candidates) {
    try {
      if (fs.statSync(path.join(c, "using-superpowers", "SKILL.md")).isFile()) return c;
    } catch {
      /* try next candidate */
    }
  }
  return candidates[0];
}

/** Resolve pstack beside superpowers in source checkouts and npm bundles. */
export function pstackSkillsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "pstack", "skills"),
    path.resolve(here, "..", "packages", "pstack", "skills"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(path.join(candidate, "how", "SKILL.md")).isFile()) return candidate;
    } catch {
      /* try next candidate */
    }
  }
  return candidates[0];
}

/** Resolve intercom's bundled skill beside superpowers in source checkouts and npm bundles. */
export function intercomSkillsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "intercom", "skills"),
    path.resolve(here, "..", "packages", "intercom", "skills"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(path.join(candidate, "pi-intercom", "SKILL.md")).isFile()) return candidate;
    } catch {
      /* try next candidate */
    }
  }
  return candidates[0];
}

/** Resolve spider-owned skills in source checkouts and npm bundles. */
export function spiderSkillsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "spider-skills"),
    path.resolve(here, "..", "packages", "superpowers", "spider-skills"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(path.join(candidate, "security-review", "SKILL.md")).isFile()) return candidate;
    } catch {
      /* try next candidate */
    }
  }
  return candidates[0];
}

export interface BundledSkillCollection {
  source: "bundled superpowers" | "bundled pstack" | "bundled spider";
  directory: string;
  skills: { name: string; path: string }[];
}

/** Filesystem-only inventory. Bundled skills never become curation records. */
export function bundledSkillCollections(): BundledSkillCollection[] {
  const collections: BundledSkillCollection[] = [
    { source: "bundled superpowers", directory: baselineSkillsDir(), skills: [] },
    { source: "bundled pstack", directory: pstackSkillsDir(), skills: [] },
    { source: "bundled spider", directory: spiderSkillsDir(), skills: [] },
  ];
  for (const collection of collections) {
    try {
      for (const entry of fs.readdirSync(collection.directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const skillPath = path.join(collection.directory, entry.name, "SKILL.md");
        try {
          if (fs.statSync(skillPath).isFile()) collection.skills.push({ name: entry.name, path: skillPath });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return collections;
}

export function projectSkillsDir(cwd: string): string {
  return path.join(cwd, ".spider", "skills");
}

export function contributeSkillPaths(cwd: string, projectTrusted = false): string[] {
  const out: string[] = [];
  // Only contribute a tier that actually exists on disk (avoids emitting a bad
  // path from an unexpected bundle layout). Spider usually loads as an extension
  // file, so pi never reads the package manifest's skills list.
  const setupSkill = path.resolve(baselineSkillsDir(), "..", "..", "..", "skills", "setup-spider");
  for (const baseline of [baselineSkillsDir(), pstackSkillsDir(), intercomSkillsDir(), setupSkill, spiderSkillsDir()]) {
    try {
      if (fs.statSync(baseline).isDirectory()) out.push(baseline);
    } catch {
      /* baseline not resolvable here; manifest still provides it */
    }
  }
  if (projectTrusted) {
    const proj = projectSkillsDir(cwd);
    try {
      if (fs.statSync(proj).isDirectory()) out.push(proj);
    } catch {
      /* no project tier */
    }
  }
  return out;
}
