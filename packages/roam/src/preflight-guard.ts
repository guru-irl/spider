import { spawn } from "node:child_process";
import { lstatSync, realpathSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import { BACKUP_WORKER, type BackupGuard } from "./preflight-backup.js";

const require = createRequire(import.meta.url);
const SANDBOX = "/usr/bin/sandbox-exec";

/** The same fixed policy is exercised against sacrificial files in the OS fixture. */
export function backupSandboxPolicy(node: string, pkg: string, output: string, sources: readonly string[]): { params: string[]; profile: string } {
  const params = ["-D", `NODE=${node}`, "-D", `PKG=${pkg}`, "-D", `OUTPUT=${output}`];
  const ancestors = new Set<string>();
  for (const path of [node, pkg, output, ...sources]) {
    let dir = dirname(path);
    while (!ancestors.has(dir)) { ancestors.add(dir); const parent = dirname(dir); if (parent === dir) break; dir = parent; }
  }
  const metadata = [...ancestors].map((path, i) => { params.push("-D", `META${i}=${path}`); return `(literal (param "META${i}"))`; });
  const reads = sources.flatMap((source, i) => ["", "-wal", "-shm", "-journal"].map((suffix, j) => {
    const name = `SOURCE${i}_${j}`; params.push("-D", `${name}=${source}${suffix}`); return `(literal (param "${name}"))`;
  }));
  const profile = `(version 1)
(deny default)
(allow process-exec (literal (param "NODE")))
(allow sysctl-read)
(allow mach-lookup)
(allow file-read-metadata ${metadata.join(" ")})
(allow file-read* (literal "/") (subpath "/usr/lib") (subpath "/System/Library") (subpath "/private/var/db/dyld") (subpath "/dev") (literal (param "NODE")) (subpath (param "PKG")) (subpath (param "OUTPUT")) ${reads.join(" ")})
(allow file-write* (subpath (param "OUTPUT")))`;
  return { params, profile };
}

/** Fail closed on platforms whose isolation has not been proved on the target runner. */
export function createBackupGuard(platform: NodeJS.Platform): BackupGuard {
  return { async run(request) {
    if (platform !== "darwin" || process.platform !== "darwin") throw new Error("Backup isolation unavailable");
    const node = realpathSync(process.execPath);
    const sqlite = realpathSync(require.resolve("better-sqlite3"));
    const binding = realpathSync(require.resolve("better-sqlite3/build/Release/better_sqlite3.node"));
    const pkg = realpathSync(dirname(require.resolve("better-sqlite3/package.json")));
    const output = request.output;
    if (!isAbsolute(output) || resolve(output) !== output || realpathSync(output) !== output ||
        !lstatSync(output).isDirectory() || readdirSync(output).length !== 0 ||
        !Array.isArray(request.sources) || request.sources.length === 0 || request.sources.length > 64 ||
        !Number.isSafeInteger(request.budgetMs) || request.budgetMs < 1 || request.budgetMs > 2147483647) throw new Error("Unsafe backup request");
    for (const source of request.sources) {
      if (!isAbsolute(source) || resolve(source) !== source || realpathSync(source) !== source ||
          !lstatSync(source).isFile() || lstatSync(source).nlink !== 1) throw new Error("Unsafe backup request");
    }
    const { params, profile } = backupSandboxPolicy(node, pkg, output, request.sources);
    return await new Promise((resolveResult, reject) => {
      const child = spawn(SANDBOX, [...params, "-p", profile, node, "-e", BACKUP_WORKER, sqlite, binding], {
        stdio: ["pipe", "pipe", "pipe"], env: { HOME: output, TMPDIR: output, PATH: "", TZ: "UTC" },
      });
      let stdout = "", stderr = "", failed = false;
      const timer = setTimeout(() => { failed = true; child.kill("SIGKILL"); }, request.budgetMs);
      child.stdout.on("data", data => { stdout += data; if (stdout.length > 65536) { failed = true; child.kill("SIGKILL"); } });
      child.stderr.on("data", data => { stderr += data; if (stderr.length > 65536) { failed = true; child.kill("SIGKILL"); } });
      child.on("error", () => { failed = true; });
      child.stdin.on("error", () => { failed = true; });
      child.on("close", code => {
        clearTimeout(timer);
        if (failed || code !== 0) return reject(new Error(stderr === "Insufficient backup space" || stderr === "Backup time budget exhausted" ? stderr : "Backup isolation failed"));
        try { resolveResult(JSON.parse(stdout)); } catch { reject(new Error("Invalid backup response")); }
      });
      child.stdin.end(JSON.stringify(request));
    });
  } };
}
