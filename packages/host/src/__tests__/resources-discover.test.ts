import { loggedWarnings } from './fixtures/warning-log.js';
import { withPiEvents, hostUnitPorts } from './fixtures/pi-events';
// Task 16 regression: booting the host extension must wire resources_discover to
// contribute the superpowers baseline skills dir (replacing the Phase-0 no-op).
// It MUST fail if the placeholder still returns undefined. VITEST is set, so the
// extension's registerSuperpowers skips the real ~/.pi/agent/AGENTS.md write.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  createAgentSessionFromServices, createAgentSessionServices, hasTrustRequiringProjectResources,
  ModelRuntime, ProjectTrustStore, SessionManager, SettingsManager,
  type ExtensionContext, type ResourcesDiscoverResult,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { registerHooks } from "../hooks";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setGlobalDbPathForTests } from "@spider/db-core";
import { baselineSkillsDir } from "@spider/superpowers";
import spiderExtension from "../extension";

const scratch = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".spider", "scratch", `res-disc-${process.pid}`);

type Handler = (event: unknown, ctx?: unknown) => unknown;

function fakePi(): { pi: unknown; handlers: Map<string, Handler[]> } {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(name: string, fn: Handler) {
      const arr = handlers.get(name) ?? [];
      arr.push(fn);
      handlers.set(name, arr);
    },
    registerTool: () => undefined,
    registerAction: () => undefined,
    registerCommand: () => undefined,
    registerMessageRenderer: () => undefined,
  };
  return { pi, handlers };
}

let trustFixtures: string;
beforeAll(() => {
  mkdirSync(scratch, { recursive: true });
  setGlobalDbPathForTests(join(scratch, "global.db"));
  // The runner's TMPDIR may be inside the checkout, where Pi checks ancestors
  // for .agents/skills. Use the system temp root when those resources exist.
  const runnerTmp = process.env.TMPDIR;
  if (hasTrustRequiringProjectResources(tmpdir())) delete process.env.TMPDIR;
  try { trustFixtures = mkdtempSync(join(tmpdir(), "spider-trust-")); }
  finally { if (runnerTmp !== undefined) process.env.TMPDIR = runnerTmp; }
});

afterAll(() => {
  setGlobalDbPathForTests(null);
  if (trustFixtures) rmSync(trustFixtures, { recursive: true, force: true });
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const originalArgv = process.argv;
afterEach(() => {
  process.argv = originalArgv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function discoverWithPi(name: string, options: {
  saved?: "cwd" | "parent" | "declined";
  policy?: "always" | "ask" | "never";
  cli?: readonly string[];
  piDecision?: boolean;
  skill?: boolean;
  reload?: boolean;
} = {}) {
  const parent = join(trustFixtures, name);
  const cwd = join(parent, "project");
  const agentDir = join(parent, "agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  process.argv = [process.execPath, "pi", ...(options.cli ?? [])];
  if (options.policy) writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: options.policy }));
  const store = new ProjectTrustStore(agentDir);
  if (options.saved === "parent" || options.saved === "declined") store.set(parent, true);
  if (options.saved === "cwd" || options.saved === "declined") store.set(cwd, options.saved === "cwd");
  if (options.skill !== false) {
    const dir = join(cwd, ".spider", "skills", "project-example");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: project-example\ndescription: An example project skill.\n---\nExample only.\n");
  }
  if (options.piDecision !== undefined) mkdirSync(join(cwd, ".pi", "skills"), { recursive: true });
  expect(hasTrustRequiringProjectResources(cwd)).toBe(options.piDecision !== undefined);
  // Match Pi's resource-free startup state, or pass its already resolved session decision.
  const piDecision = options.piDecision ?? store.get(cwd) ?? true;
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: piDecision });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  const notices = vi.fn();
  let context: ExtensionContext | undefined;
  const services = await createAgentSessionServices({
    cwd, agentDir, settingsManager, modelRuntime,
    resourceLoaderOptions: {
      noExtensions: true, noContextFiles: true, noSkills: true,
      extensionFactories: [pi => {
        registerHooks({ on: (name, handler) => {
          if (name === "resources_discover") pi.on(name, (event, ctx) => {
            context = ctx;
            return handler(event, ctx) as ResourcesDiscoverResult | undefined;
          });
        } });
      }],
    },
  });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd) });
  try {
    await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify: notices } });
    expect(context?.isProjectTrusted()).toBe(piDecision);
    if (options.reload) await session.reload();
    return {
      cwd, notices, warnings: loggedWarnings(session.sessionManager.getSessionId(), "skills"),
      hasProjectSkill: services.resourceLoader.getSkills().skills.some(skill => skill.name === "project-example"),
    };
  } finally { session.dispose(); }
}

describe("resources_discover", () => {
  it.each([
    ["unsaved", {}, false],
    ["saved", { saved: "cwd" }, true],
    ["parent", { saved: "parent" }, true],
    ["closest decision", { saved: "declined", policy: "always" }, false],
    ["global always", { policy: "always" }, true],
    ["global never", { policy: "never" }, false],
    ["approve flag", { cli: ["--approve"], policy: "never" }, true],
    ["no-approve flag", { cli: ["--no-approve"], policy: "always" }, false],
    ["positional approve", { cli: ["--", "--approve"] }, false],
    ["Pi session declined", { piDecision: false, saved: "cwd", policy: "always" }, false],
    ["Pi session trusted", { piDecision: true }, true],
  ] as const)("decides whether to load repository skills: %s", async (name, options, expected) => {
    const { hasProjectSkill } = await discoverWithPi(name, options);
    expect(hasProjectSkill).toBe(expected);
  });

  it("notifies once when it skips repository skills", async () => {
    const { cwd, notices, warnings, hasProjectSkill } = await discoverWithPi("notice", { reload: true });
    expect(notices).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(cwd), "warning");
    expect(notices.mock.calls[0]![0]).toContain("/trust");
    expect(warnings).toEqual([]);
    expect(hasProjectSkill).toBe(false);
  });

  it("does not notify when there is no repository skills directory", async () => {
    const { notices } = await discoverWithPi("no-skill-dir", { skill: false });
    expect(notices).not.toHaveBeenCalled();
  });

  it.each([undefined, () => { throw new Error("trust unavailable"); }])("defaults to untrusted when trust is unavailable", async isProjectTrusted => {
    const { pi, handlers } = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const proj = join(scratch, "trust-unavailable");
    const projectSkills = join(proj, ".spider", "skills");
    mkdirSync(projectSkills, { recursive: true });
    const paths: string[] = [];
    for (const h of handlers.get("resources_discover") ?? []) {
      const result = await h({ type: "resources_discover", cwd: proj, reason: "startup" }, { cwd: proj, isProjectTrusted }) as { skillPaths?: string[] } | undefined;
      paths.push(...(result?.skillPaths ?? []));
    }
    expect(paths).not.toContain(projectSkills);
    expect(paths).toContain(baselineSkillsDir());
  });

  it("contributes every bundled skill collection", async () => {
    const { pi, handlers } = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);

    const discover = handlers.get("resources_discover");
    expect(discover, "a resources_discover handler is registered").toBeTruthy();
    expect(discover!.length).toBeGreaterThanOrEqual(1);

    // Merge every registered handler's contribution (pi aggregates them).
    const proj = join(scratch, "proj");
    mkdirSync(proj, { recursive: true });
    const paths: string[] = [];
    for (const h of discover!) {
      const r = (await h({ type: "resources_discover", cwd: proj, reason: "startup" })) as { skillPaths?: string[] } | undefined;
      if (r?.skillPaths) paths.push(...r.skillPaths);
    }
    expect(paths).toContain(baselineSkillsDir());
    expect(paths).toContain(resolve("packages/pstack/skills"));
    // Spider loads through an extension file, not as a pi package, so pi never reads the
    // package manifest's skills list. The intercom skill must come from this hook.
    expect(paths).toContain(resolve("packages/intercom/skills"));
    expect(paths).toContain(resolve("skills/setup-spider"));
    expect(paths).toContain(resolve("packages/superpowers/spider-skills"));
  });
});
