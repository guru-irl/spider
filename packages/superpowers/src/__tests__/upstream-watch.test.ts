import { describe, it, expect, beforeAll, afterAll, onTestFinished } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { openGlobal, openDbAt, migrate, setGlobalDbPathForTests } from "@spider/db-core";
import { diffUpstream, runUpstreamWatch, seedUpstreamRefs, markReviewed, DEFAULT_UPSTREAM_REFS, type GitRunner } from "../upstream-watch.js";
import { testScratchPath } from "./testutil.js";
import { setImmediate } from "node:timers/promises";

type TestGitOptions = Parameters<GitRunner>[2];

function execGit(
  repo: string,
  args: string[],
  options: TestGitOptions,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, {
      cwd: repo,
      encoding: "utf8",
      timeout: options.timeoutMs,
      env: { ...process.env, ...extraEnv, ...options.env },
    }, (error, stdout, stderr) => {
      if (error) {
        Object.assign(error, { stderr });
        reject(error);
      } else {
        resolve(stdout);
      }
    });
  });
}

const realGit: GitRunner = (repo, args, options) => execGit(repo, args, options);

function tempRepo(dir = testScratchPath(`uw-repo-${process.pid}-${Math.random().toString(36).slice(2)}`)) {
  fs.mkdirSync(dir, { recursive: true });
  const run = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  run("init", "-q");
  run("symbolic-ref", "HEAD", "refs/heads/main");
  run("config", "user.email", "t@t"); run("config", "user.name", "t");
  return {
    dir,
    commit(msg: string, file = "f.txt") {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), msg);
      run("add", "."); run("commit", "-q", "-m", msg);
      return run("rev-parse", "HEAD").trim();
    },
    tag(name: string) {
      run("tag", "-a", name, "-m", name);
    },
  };
}

describe("diffUpstream", () => {
  it("first run (no last-reviewed) records head with zero candidates", async () => {
    const r = tempRepo();
    const head = r.commit("initial");
    const res = await diffUpstream({ package: "superpowers", upstreamRepo: "obra/superpowers" }, r.dir, realGit);
    expect(res.head).toBe(head);
    expect(res.candidates).toEqual([]);
  });

  it("surfaces one candidate per new upstream commit since last-reviewed", async () => {
    const r = tempRepo();
    const base = r.commit("base");
    const c1 = r.commit("feat: one");
    const c2 = r.commit("fix: two");
    const res = await diffUpstream({ package: "superpowers", upstreamRepo: "obra/superpowers", lastReviewedCommit: base }, r.dir, realGit);
    expect(res.head).toBe(c2);
    expect(res.candidates.map((c) => c.subject)).toEqual(["feat: one", "fix: two"]);
    expect(res.candidates.map((c) => c.commit)).toEqual([c1, c2]);
    expect(res.candidates.every((c) => c.package === "superpowers")).toBe(true);
  });
});

// Hermetic: point openGlobal() at a scratch DB so tests never touch the real
// ~/.pi/agent/spider/spider.db. Reset after.
beforeAll(() => {
  const scratchGlobalDb = testScratchPath(`uw-global-${process.pid}-${Math.random().toString(36).slice(2)}.db`);
  setGlobalDbPathForTests(scratchGlobalDb);
});
afterAll(() => { setGlobalDbPathForTests(null); });

function configureUpstream(
  upstreamRepo: string,
  lastReviewedCommit: string | null,
  upstreamRef = "main",
): ReturnType<typeof openGlobal> {
  const gdb = openGlobal();
  migrate(gdb, "global");
  seedUpstreamRefs(gdb);
  gdb.prepare(
    `UPDATE upstream_refs
     SET upstream_repo=@repo, upstream_ref=@ref, last_reviewed_commit=@baseline,
         last_checked_at=0, notes=NULL
     WHERE package='superpowers'`,
  ).run({ repo: upstreamRepo, ref: upstreamRef, baseline: lastReviewedCommit });
  return gdb;
}

function mirrorRoot(name: string): string {
  return testScratchPath(`uw-mirrors-${name}-${process.pid}-${Math.random().toString(36).slice(2)}`);
}

describe("real upstream resolution", () => {
  it("resolves upstream main in its mirror rather than the consumer repository main", async () => {
    const upstream = tempRepo();
    const baseline = upstream.commit("upstream baseline");
    const upstreamHead = upstream.commit("upstream head");
    const consumer = tempRepo();
    const consumerHead = consumer.commit("consumer main");
    const gdb = configureUpstream(upstream.dir, baseline);

    const report = await runUpstreamWatch(gdb, {
      git: realGit,
      // This reproduces the old host wiring: resolving `main` here returns the
      // consumer's own head. Correct code ignores it and resolves in the mirror.
      localRepos: { superpowers: consumer.dir },
      mirrorRoot: mirrorRoot("upstream-not-consumer"),
      packages: ["superpowers"],
    } as never);

    const result = report.packages[0];
    expect(result.head).toBe(upstreamHead);
    expect(result.head).not.toBe(consumerHead);
    expect(result.state).toBe("candidates");
    expect(result.candidates.map((candidate) => candidate.subject)).toEqual(["upstream head"]);
  });

  it("reports no-baseline with the exact command for establishing one", async () => {
    const upstream = tempRepo();
    upstream.commit("initial");
    const gdb = configureUpstream(upstream.dir, null);

    const report = await runUpstreamWatch(gdb, {
      git: realGit,
      mirrorRoot: mirrorRoot("no-baseline"),
      packages: ["superpowers"],
    } as never);

    const result = report.packages[0];
    expect(result.state).toBe("no-baseline");
    expect(result.reason).toContain("spider control upstream-watch --mark superpowers <ref>");
    expect(result.candidates).toEqual([]);
  });

  it("reports fetch-failed with a reason and does not throw", async () => {
    const missing = testScratchPath(`uw-missing-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const gdb = configureUpstream(missing, null);

    const report = await runUpstreamWatch(gdb, {
      git: realGit,
      mirrorRoot: mirrorRoot("fetch-failed"),
      packages: ["superpowers"],
    } as never);

    const result = report.packages[0];
    expect(result.state).toBe("fetch-failed");
    expect(result.reason).toBeTruthy();
    expect(result.candidates).toEqual([]);
  });

  it("resolves a mark tag to its full commit SHA before storing it", async () => {
    const upstream = tempRepo();
    const tagged = upstream.commit("release");
    upstream.tag("v1.0.0");
    const root = mirrorRoot("mark-tag");
    const gdb = configureUpstream(upstream.dir, null);
    await runUpstreamWatch(gdb, { git: realGit, mirrorRoot: root, packages: ["superpowers"] } as never);

    const resolved = await markReviewed(gdb, "superpowers", "v1.0.0", { git: realGit, mirrorRoot: root } as never);

    expect(resolved).toBe(tagged);
    const row = gdb.prepare("SELECT last_reviewed_commit FROM upstream_refs WHERE package='superpowers'").get() as { last_reviewed_commit: string };
    expect(row.last_reviewed_commit).toBe(tagged);
  });

  it("rejects an unknown mark ref without changing the baseline", async () => {
    const upstream = tempRepo();
    const head = upstream.commit("release");
    const root = mirrorRoot("mark-unknown");
    const gdb = configureUpstream(upstream.dir, head);
    await runUpstreamWatch(gdb, { git: realGit, mirrorRoot: root, packages: ["superpowers"] } as never);

    await expect(markReviewed(gdb, "superpowers", "not-a-ref", { git: realGit, mirrorRoot: root } as never)).rejects.toThrow(/not-a-ref/);
    const row = gdb.prepare("SELECT last_reviewed_commit FROM upstream_refs WHERE package='superpowers'").get() as { last_reviewed_commit: string };
    expect(row.last_reviewed_commit).toBe(head);
  });

  it("reports up-to-date only when a baseline exists and the range is empty", async () => {
    const upstream = tempRepo();
    const head = upstream.commit("release");
    const gdb = configureUpstream(upstream.dir, head);

    const report = await runUpstreamWatch(gdb, {
      git: realGit,
      mirrorRoot: mirrorRoot("up-to-date"),
      packages: ["superpowers"],
    } as never);

    expect(report.packages[0].state).toBe("up-to-date");
    expect(report.packages[0].head).toBe(head);
    expect(report.packages[0].candidates).toEqual([]);
  });
});

function repositoryKey(repository: string | { url: string }): string {
  const url = typeof repository === "string" ? repository : repository.url;
  let key = url.replace(/^git\+/i, "").replace(/^[a-z][a-z\d+.-]*:\/\//i, "").replace(/^[^/@]+@/, "");
  key = key.replace(/^([^/:]+):\d+(?=\/)/, "$1");
  key = key.replace(/^github:/i, "github.com/").replace(/^gitlab:/i, "gitlab.com/").replace(/^bitbucket:/i, "bitbucket.org/").replace(/^([^/:]+):/, "$1/");
  key = key.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
  return key.split("/").length === 2 ? `github.com/${key}` : key;
}

function ownRepository(): string {
  const manifest = JSON.parse(fs.readFileSync(new URL("../../../../package.json", import.meta.url), "utf8"));
  return repositoryKey(manifest.repository);
}

const repositoryForms = [
  "https://github.com/example/project",
  "http://github.com/example/project",
  "git+https://github.com/example/project.git",
  "ssh://git@github.com/example/project.git",
  "git@github.com:example/project.git",
  "git://github.com/example/project.git",
  "https://github.com/example/project.git/",
  "https://GitHub.com/Example/Project",
  "github:example/project",
  "example/project",
];

describe("own repository URL normalization", () => {
  it.each([
    ["ssh://git@github.com:22/example/project.git", "github.com/example/project"],
    ["gitlab:example/project", "gitlab.com/example/project"],
    ["bitbucket:example/project", "bitbucket.org/example/project"],
  ])("canonicalizes %s with ports or provider shorthands", (url, expected) => {
    expect(repositoryKey(url)).toBe(expected);
    expect(repositoryKey({ url })).toBe(expected);
  });

  it.each(repositoryForms)("canonicalizes %s independently", (url) => {
    expect(repositoryKey(url)).toBe("github.com/example/project");
    expect(repositoryKey({ url })).toBe("github.com/example/project");
  });
});

describe("pstack upstream", () => {
  const legacy = "https://github.com/michael-denyer/pstack-claude";
  const official = "https://github.com/cursor/plugins";
  const reviewed = "37a77f767cd0a409a746e00bff005f6a9166d218";
  const expected = { upstream_repo: official, upstream_ref: "main", last_reviewed_commit: reviewed };

  function fixture() {
    const root = fs.mkdtempSync(testScratchPath("uw-pstack-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const db = openDbAt(path.join(root, "global.db"), "global");
    onTestFinished(() => db.close());
    migrate(db, "global");
    const read = () => db.prepare("SELECT * FROM upstream_refs WHERE package='pstack'").get();
    function save(repo: string, ref: string, baseline: string | null) {
      db.prepare(`INSERT OR REPLACE INTO upstream_refs VALUES ('pstack', ?, ?, ?, 123, 'previous head')`)
        .run(repo, ref, baseline);
    }
    return { root, db, read, save };
  }

  it("seeds the reviewed Cursor revision on a fresh install", () => {
    const { db, read } = fixture();
    seedUpstreamRefs(db);
    expect(db.prepare("SELECT package FROM upstream_refs").all()).toHaveLength(5);
    expect(read()).toMatchObject(expected);
  });

  it.each(["046341e3aaf2405083973a37f860d0d2ea98e18a", "ef14a979d2c0769e98d11ec2d45ac0a41ceaea6c", null])(
    "replaces the managed port baseline %s and clears its check result", baseline => {
      const { db, read, save } = fixture();
      save(legacy, "main", baseline);
      seedUpstreamRefs(db);
      expect(read()).toEqual({ package: "pstack", ...expected, last_checked_at: 0, notes: null });
    },
  );

  it.each([[legacy, "release"], ["custom-source", "main"], ["custom-source", "custom-branch"], [official, "main"]])(
    "preserves saved reviews on %s at %s", (repo, ref) => {
      const { db, read, save } = fixture();
      save(repo, ref, "a".repeat(40));
      const saved = read();
      seedUpstreamRefs(db);
      seedUpstreamRefs(db);
      expect(read()).toEqual(saved);
    },
  );

  it("rejects port marks before watch, after migration and after fetching Cursor", async () => {
    const { db, root, read, save } = fixture();
    const port = tempRepo(path.join(root, "port"));
    const stale = port.commit("port head");
    execFileSync("git", ["clone", "--bare", "--quiet", port.dir, path.join(root, "pstack")]);
    save(legacy, "main", "046341e3aaf2405083973a37f860d0d2ea98e18a");
    const plugins = tempRepo(path.join(root, "plugins"));
    const head = plugins.commit("official head");
    // Rewrite only the transport. Git still stores the configured origin.
    const git: GitRunner = (repo, args, options) => execGit(repo,
      args[0] === "fetch" ? ["-c", `url.${plugins.dir}.insteadOf=${official}`, ...args] : args,
      options, { GIT_ALLOW_PROTOCOL: "file" });
    const deps = { git, mirrorRoot: root, packages: ["pstack"] };
    await expect(markReviewed(db, "pstack", "main", deps)).rejects.toThrow(/upstream-watch/);
    seedUpstreamRefs(db);
    await expect(markReviewed(db, "pstack", "main", deps)).rejects.toThrow(/upstream-watch/);
    expect(read()).toMatchObject(expected);
    save(official, "main", head);
    expect((await runUpstreamWatch(db, deps)).packages[0]).toMatchObject({ state: "up-to-date", head });
    await expect(markReviewed(db, "pstack", stale, deps)).rejects.toThrow(/upstream-watch/);
    expect(read()).toMatchObject({ last_reviewed_commit: head });
    await expect(markReviewed(db, "pstack", "main", deps)).resolves.toBe(head);
  });

  it("reports only pstack/ changes from Cursor but keeps whole-repo history for custom sources", async () => {
    const { root } = fixture();
    const plugins = tempRepo(path.join(root, "plugins"));
    const base = plugins.commit("reviewed");
    const change = plugins.commit("plugin metadata", "pstack/plugin.json");
    const head = plugins.commit("other plugin", "pstack-extra/plugin.json");
    const check = { package: "pstack", upstreamRepo: official, lastReviewedCommit: base };
    const result = await diffUpstream(check, plugins.dir, realGit);
    expect(result.head).toBe(head);
    expect(result.candidates.map(c => c.commit)).toEqual([change]);
    expect((await diffUpstream({ ...check, lastReviewedCommit: change }, plugins.dir, realGit)).state).toBe("up-to-date");
    const custom = await diffUpstream({ ...check, upstreamRepo: "custom-source" }, plugins.dir, realGit);
    expect(custom.candidates.map(c => c.commit)).toEqual([change, head]);
  });
});

describe("seedUpstreamRefs", () => {
  it("does not seed the retired todo package as a default upstream", () => {
    const root = fs.mkdtempSync(testScratchPath("uw-retired-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const db = openDbAt(path.join(root, "global.db"), "global");
    try {
      migrate(db, "global");
      seedUpstreamRefs(db);
      expect(db.prepare("SELECT package, upstream_repo FROM upstream_refs WHERE package='todo'").get()).toBeUndefined();
    } finally { db.close(); }
  });

  it("does not seed the consumer's own repository as a watched upstream", () => {
    const db = openDbAt(testScratchPath(`uw-own-repo-${process.pid}-${Math.random().toString(36).slice(2)}.db`), "global");
    try {
      migrate(db, "global");
      seedUpstreamRefs(db);
      const rows = db.prepare("SELECT upstream_repo FROM upstream_refs").all() as Array<{ upstream_repo: string }>;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.map((row) => repositoryKey(row.upstream_repo))).not.toContain(ownRepository());
      expect(DEFAULT_UPSTREAM_REFS.map((ref) => repositoryKey(ref.upstreamRepo))).not.toContain(ownRepository());
    } finally {
      db.close();
    }
  });

  it("ignores retired todo refs without rewriting them or polling the mirror", async () => {
    const root = fs.mkdtempSync(testScratchPath("uw-seed-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const db = openDbAt(path.join(root, "global.db"), "global");
    try {
      migrate(db, "global");
      db.prepare(`INSERT INTO upstream_refs (package, upstream_repo, upstream_ref, last_checked_at)
        VALUES ('todo', 'legacy-source', 'master', 0)`).run();
      seedUpstreamRefs(db);
      const ref = (pkg: string) => (db.prepare("SELECT upstream_ref FROM upstream_refs WHERE package=?").get(pkg) as { upstream_ref: string }).upstream_ref;
      expect(ref("todo")).toBe("master");
      db.prepare("UPDATE upstream_refs SET upstream_ref='main', last_reviewed_commit='reviewed', upstream_repo='local-source' WHERE package='todo'").run();
      db.prepare("UPDATE upstream_refs SET upstream_ref='custom' WHERE package='memory'").run();
      seedUpstreamRefs(db);
      seedUpstreamRefs(db);
      expect(ref("todo")).toBe("main");
      const result = await runUpstreamWatch(db, {
        git: async () => { throw new Error("Unexpected retired mirror lookup"); },
        mirrorRoot: root, packages: ["todo"],
      });
      expect(result.packages).toEqual([]);
      expect(db.prepare("SELECT upstream_repo, last_reviewed_commit FROM upstream_refs WHERE package='todo'").get()).toEqual({ upstream_repo: "local-source", last_reviewed_commit: "reviewed" });
      expect(ref("memory")).toBe("custom");
      db.prepare("UPDATE upstream_refs SET upstream_ref='release' WHERE package='todo'").run();
      seedUpstreamRefs(db);
      expect(ref("todo")).toBe("release");
    } finally {
      db.close();
    }
  });
});

describe("markReviewed first-party exclusion", () => {
  it("rejects db-core even with a retained row and an existing mirror without changing its baseline", async () => {
    const upstream = tempRepo();
    upstream.commit("old first-party mirror");
    const root = mirrorRoot("mark-first-party");
    const gdb = openDbAt(testScratchPath(`uw-mark-self-${process.pid}-${Math.random().toString(36).slice(2)}.db`), "global");
    fs.mkdirSync(root, { recursive: true });
    execFileSync("git", ["clone", "--bare", "--quiet", upstream.dir, path.join(root, "db-core")]);
    try {
      migrate(gdb, "global");
      gdb.prepare(`INSERT INTO upstream_refs (package, upstream_repo, upstream_ref, last_reviewed_commit, last_checked_at)
        VALUES ('db-core', ?, 'main', 'saved-review', 123)`).run(ownRepository());
      await expect(markReviewed(gdb, "db-core", "main", { git: realGit, mirrorRoot: root }))
        .rejects.toThrow(/'db-core' is first-party and not watched/);
      expect(gdb.prepare("SELECT last_reviewed_commit FROM upstream_refs WHERE package='db-core'").get())
        .toEqual({ last_reviewed_commit: "saved-review" });
    } finally {
      gdb.close();
    }
  });
});

describe("runUpstreamWatch", () => {
  it("ignores an existing first-party db-core row without deleting its saved state", async () => {
    const gdb = openDbAt(testScratchPath(`uw-legacy-self-${process.pid}-${Math.random().toString(36).slice(2)}.db`), "global");
    const root = mirrorRoot("legacy-self");
    try {
      migrate(gdb, "global");
      gdb.prepare(`INSERT INTO upstream_refs (package, upstream_repo, upstream_ref, last_reviewed_commit, last_checked_at)
        VALUES ('db-core', ?, 'main', 'saved-review', 123)`).run(ownRepository());
      const report = await runUpstreamWatch(gdb, {
        git: async () => { throw new Error("The consumer repository must never be fetched"); },
        mirrorRoot: root,
        packages: ["db-core"],
      });
      expect(report.packages).toEqual([]);
      const unfilteredReport = await runUpstreamWatch(gdb, {
        git: async () => { throw new Error("Fixture upstreams are offline"); },
        mirrorRoot: root,
      });
      expect(unfilteredReport.packages.length).toBeGreaterThan(0);
      expect(unfilteredReport.packages.map((result) => result.package)).not.toContain("db-core");
      expect(fs.existsSync(path.join(root, "db-core"))).toBe(false);
      expect(gdb.prepare("SELECT last_reviewed_commit, last_checked_at FROM upstream_refs WHERE package='db-core'").get())
        .toEqual({ last_reviewed_commit: "saved-review", last_checked_at: 123 });
    } finally {
      gdb.close();
    }
  });

  it("returns findings on every check without creating work", async () => {
    const r = tempRepo();
    const base = r.commit("base");
    r.commit("feat: alpha");
    r.commit("fix: beta");

    const gdb = configureUpstream(r.dir, base);
    const deps = { git: realGit, mirrorRoot: mirrorRoot("findings"), packages: ["superpowers"] };
    const rep1 = await runUpstreamWatch(gdb, deps);
    const sp = rep1.packages.find((p) => p.package === "superpowers")!;
    expect(sp.candidates.map((c) => c.subject)).toEqual(["feat: alpha", "fix: beta"]);
    expect(rep1).not.toHaveProperty("todosAdded");

    const checked = (gdb.prepare("SELECT last_checked_at FROM upstream_refs WHERE package='superpowers'").get() as { last_checked_at: number }).last_checked_at;
    expect(checked).toBeGreaterThan(0);

    const rep2 = await runUpstreamWatch(gdb, deps);
    expect(rep2.packages).toEqual(rep1.packages);
  });
});

describe("runUpstreamWatch concurrency", () => {
  it("overlaps four blocked fetches, continues after failure, and publishes in input order", async () => {
    const gdb = configureUpstream("fixture", "baseline");
    gdb.prepare("UPDATE upstream_refs SET last_reviewed_commit='baseline'").run();
    // An extra fixture target exercises replacement workers as the default set grows.
    gdb.prepare(`INSERT INTO upstream_refs (package, upstream_repo, upstream_ref, last_reviewed_commit, last_checked_at)
      VALUES ('fixture-extra', 'fixture', 'main', 'baseline', 0)`).run();
    const input = [...DEFAULT_UPSTREAM_REFS.map((ref) => ref.package), "fixture-extra"];
    // Exercise a different SQLite scan plan instead of mirroring the production query.
    gdb.pragma("reverse_unordered_selects = ON");
    const gates = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
    const started: string[] = [];
    let active = 0;
    let peak = 0;
    let releasing = false;
    const git: GitRunner = async (repo, args, options) => {
      const pkg = decodeURIComponent(path.basename(repo));
      if (args[0] === "fetch") {
        expect(options.timeoutMs).toBe(60_000);
        started.push(pkg);
        active++;
        peak = Math.max(peak, active);
        try {
          if (!releasing) await new Promise<void>((resolve, reject) => gates.set(pkg, { resolve, reject }));
        } finally { active--; }
      }
      if (args[0] === "for-each-ref") return "refs/remotes/origin/main\nrefs/remotes/origin/master\n";
      if (args[0] === "rev-parse") return args.at(-1) === "baseline^{commit}" ? "baseline" : `${pkg}-head`;
      if (args[0] === "log") return `${pkg}-commit\x1ffeat: ${pkg}`;
      return "";
    };
    const pending = runUpstreamWatch(gdb, { git, mirrorRoot: mirrorRoot("barriers") });
    try {
      // One event-loop turn drains setup promises. No gate can finish until released.
      await setImmediate();
      expect(started).toEqual(input.slice(0, 4));
      expect(active).toBe(4);
      gates.get(input[3])!.reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
      await setImmediate();
      expect(started).toEqual(input.slice(0, 5));
      gates.get(input[2])!.resolve();
      await setImmediate();
      expect(started).toEqual(input.slice(0, 6));
      expect(peak).toBe(4);
      for (const pkg of [...input.slice(4), input[1], input[0]]) {
        gates.get(pkg)!.resolve();
        await setImmediate();
      }
      const report = await pending;
      expect(report.packages.map((result) => result.package)).toEqual(input);
      expect(report.packages[3].state).toBe("fetch-failed");
      expect(report.packages[3].reason).toContain("60000ms");
      expect(report.packages.filter((result) => result.state === "candidates")).toHaveLength(input.length - 1);
      expect(report.packages.flatMap(p => p.candidates.map(c => c.package))).toEqual(input.filter((_, index) => index !== 3));
    } finally {
      releasing = true;
      for (const gate of gates.values()) gate.resolve();
      await pending;
      gdb.pragma("reverse_unordered_selects = OFF");
      gdb.prepare("DELETE FROM upstream_refs WHERE package='fixture-extra'").run();
    }
  });
});

describe("runUpstreamWatch resilience", () => {
  it("reports an unreachable baseline and never throws", async () => {
    const upstream = tempRepo();
    upstream.commit("head");
    const gdb = configureUpstream(upstream.dir, "deadbeef");

    const report = await runUpstreamWatch(gdb, {
      git: realGit,
      mirrorRoot: mirrorRoot("unreachable-baseline"),
      packages: ["superpowers"],
    });
    const result = report.packages[0];
    expect(result.state).toBe("unreachable");
    expect(result.reason).toBeTruthy();
    expect(result.candidates).toEqual([]);
  });

  it("supplies bounded non-interactive options when a local remote requests credentials", async () => {
    const helperDir = testScratchPath(`uw-credential-helper-${process.pid}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(helperDir, { recursive: true });
    const helper = path.join(helperDir, "git-remote-credentialfixture");
    fs.writeFileSync(helper, [
      "#!/bin/sh",
      ": \"${GIT_TERMINAL_PROMPT:?missing GIT_TERMINAL_PROMPT}\"",
      ": \"${GIT_ASKPASS:?missing GIT_ASKPASS}\"",
      "\"$GIT_ASKPASS\" 'Username for credential fixture' >/dev/null",
      "exit 1",
      "",
    ].join("\n"));
    fs.chmodSync(helper, 0o755);

    const invocations: Array<{ args: string[]; options: TestGitOptions }> = [];
    const git: GitRunner = (repo, args, options) => {
      invocations.push({ args, options });
      return execGit(repo, args, options, {
        PATH: `${helperDir}${path.delimiter}${process.env.PATH ?? ""}`,
      });
    };
    const gdb = configureUpstream("credentialfixture::credential-required", null);

    const started = Date.now();
    const report = await runUpstreamWatch(gdb, {
      git,
      mirrorRoot: mirrorRoot("credential-failure"),
      packages: ["superpowers"],
    });

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(report.packages[0].state).toBe("fetch-failed");
    expect(report.packages[0].reason).toBeTruthy();
    expect(invocations.length).toBeGreaterThan(0);
    expect(invocations.every(({ options }) => options.timeoutMs > 0)).toBe(true);
    expect(invocations.every(({ options }) => options.env.GIT_TERMINAL_PROMPT === "0")).toBe(true);
    expect(invocations.every(({ options }) => options.env.GIT_ASKPASS === "true")).toBe(true);
    expect(invocations.every(({ options }) => options.env.SSH_ASKPASS === "true")).toBe(true);
    expect(invocations.every(({ options }) => options.env.GIT_SSH_COMMAND === "ssh -oBatchMode=yes")).toBe(true);
  });

  it("reports a simulated fetch timeout and continues checking other packages", async () => {
    const superpowers = tempRepo();
    superpowers.commit("superpowers head");
    const memory = tempRepo();
    memory.commit("memory head");
    const gdb = configureUpstream(superpowers.dir, null);
    gdb.prepare(
      `UPDATE upstream_refs
       SET upstream_repo=@repo, upstream_ref='main', last_reviewed_commit=NULL,
           last_checked_at=0, notes=NULL
       WHERE package='memory'`,
    ).run({ repo: memory.dir });
    const git: GitRunner = async (repo, args, options) => {
      if (repo.endsWith(encodeURIComponent("superpowers")) && args[0] === "fetch") {
        throw Object.assign(new Error("git process was terminated"), { code: "ETIMEDOUT", killed: true });
      }
      return realGit(repo, args, options);
    };

    const report = await runUpstreamWatch(gdb, {
      git,
      mirrorRoot: mirrorRoot("timeout-continues"),
      packages: ["superpowers", "memory"],
    });

    expect(report.packages).toHaveLength(2);
    expect(report.packages[0].state).toBe("fetch-failed");
    expect(report.packages[0].reason).toMatch(/timed out/i);
    expect(report.packages[1].package).toBe("memory");
    expect(report.packages[1].state).toBe("no-baseline");
  });
});
