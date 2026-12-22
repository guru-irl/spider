import * as launcherFs from "node:fs";
import { spawnSync as launcherSpawn } from "node:child_process";
import * as launcherPath from "node:path";
import { homedir as launcherHome } from "node:os";
import { atomicWrite } from "./selected-files";
import type { Diagnostic } from "./contracts";

// This also recognizes launchers installed before provisioning wrote them.
const launcherMarker = "# Installed by spider roam: `pi` on this box starts the roaming Pi with";
const launcherMaxBytes = 32 * 1024;
const launcherChanged = Symbol("box Pi launcher changed");
const launcherQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function renderPiLauncher(paths: { agentDir: string; globalRoot: string; pi: string; node: string }): Buffer {
  const values = { PI_CODING_AGENT_DIR: paths.agentDir, SPIDER_GLOBAL_ROOT: paths.globalRoot, SPIDER_ROAM_PI: paths.pi };
  return Buffer.from([
    "#!/bin/sh", launcherMarker, "# everything spider and roaming need. Explicit settings still win.",
    ...Object.entries(values).map(([name, path]) => '[ "${' + name + '+x}" ] || ' + name + '=' + launcherQuote(path)),
    "export " + Object.keys(values).join(" "), 'exec ' + launcherQuote(paths.node) + ' ' + launcherQuote(paths.pi) + ' "$@"', "",
  ].join("\n"));
}

function launcherOwned(info: launcherFs.Stats): boolean {
  return (typeof process.getuid !== "function" || info.uid === process.getuid()) && (info.mode & 0o7022) === 0;
}
function launcherDirectory(path: string): "missing" | "safe" | "unsafe" {
  try {
    const info = launcherFs.lstatSync(path, { throwIfNoEntry: false });
    if (!info) return "missing";
    return info.isDirectory() && launcherOwned(info) && launcherFs.realpathSync(path) === path ? "safe" : "unsafe";
  } catch { return "unsafe"; }
}
function sameLauncherFile(a: launcherFs.Stats, b: launcherFs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.nlink === b.nlink && a.mode === b.mode &&
    a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function readPiLauncher(file: string) {
  try {
    const entry = launcherFs.lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return { kind: "missing" } as const;
    if (!entry.isFile() || !launcherOwned(entry) || entry.nlink !== 1 || entry.size > launcherMaxBytes) return { kind: "unmanaged" } as const;
    const fd = launcherFs.openSync(file, launcherFs.constants.O_RDONLY | launcherFs.constants.O_NOFOLLOW | launcherFs.constants.O_NONBLOCK);
    try {
      const info = launcherFs.fstatSync(fd);
      if (!sameLauncherFile(entry, info)) return { kind: "unmanaged" } as const;
      const bytes = Buffer.alloc(info.size);
      if (launcherFs.readSync(fd, bytes) !== bytes.length || bytes.toString("utf8").split("\n", 2)[1] !== launcherMarker ||
          !sameLauncherFile(info, launcherFs.fstatSync(fd))) return { kind: "unmanaged" } as const;
      return { kind: "managed", info, bytes } as const;
    } finally { launcherFs.closeSync(fd); }
  } catch { return { kind: "unmanaged" } as const; }
}

export function installBoxPiLauncher(home: string, paths: { agentDir: string; globalRoot: string; pi: string; node: string }): void {
  if (launcherDirectory(home) !== "safe") return;
  const bin = launcherPath.join(home, "bin"), file = launcherPath.join(bin, "pi");
  if (launcherDirectory(bin) === "missing") {
    try { launcherFs.mkdirSync(bin, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  if (launcherDirectory(bin) !== "safe") return;
  const prior = readPiLauncher(file);
  if (prior.kind === "unmanaged") return;
  const bytes = renderPiLauncher(paths);
  if (prior.kind === "managed" && (prior.info.mode & 0o100) && prior.bytes.equals(bytes)) return;
  try {
    atomicWrite(file, bytes, 0o700, prior.kind === "missing", ".spider-pi-", () => {
      if (launcherDirectory(home) !== "safe" || launcherDirectory(bin) !== "safe") throw launcherChanged;
      const current = readPiLauncher(file);
      if (current.kind !== "managed" || prior.kind !== "managed" || !sameLauncherFile(prior.info, current.info) ||
          !prior.bytes.equals(current.bytes)) throw launcherChanged;
    });
  } catch (error) {
    if (error !== launcherChanged && !(prior.kind === "missing" && (error as NodeJS.ErrnoException).code === "EEXIST")) throw error;
  }
}

/** Inspect the real PATH lookup without running any candidate or honoring SPIDER_ROAM_PI. */
/** Deploy invokes the absolute managed launcher. A login shell's PATH is
 * a separate diagnostic and must not be inferred from the worker PATH. */
export function boxPiLauncherState(home:string):'ok'|'missing'|'unsafe' {
  if(launcherDirectory(home)!=='safe')return 'unsafe';
  const bin=launcherPath.join(home,'bin'),directory=launcherDirectory(bin);
  if(directory!=='safe')return directory;
  const file=readPiLauncher(launcherPath.join(bin,'pi'));
  if(file.kind==='missing')return 'missing';
  return file.kind==='managed' && (file.info.mode&0o100)!==0?'ok':'unsafe';
}

export function boxPiLauncherDiagnostics(home: string = launcherHome(), path: string | undefined = process.env.PATH, loginShell = false): Diagnostic[] {
  const bin = launcherPath.join(home, "bin"), file = launcherPath.join(bin, "pi");
  const warning = (reason: string) => [{ severity: "warning" as const, reason, repairCommand: null }];
  if (launcherDirectory(home) !== "safe") return warning("pi-launcher-unsafe-home: Spider cannot manage the Pi launcher through an unsafe or symlinked home directory.");
  const directory = launcherDirectory(bin);
  const state = directory === "safe" ? readPiLauncher(file).kind : directory === "missing" ? "missing" : "unmanaged";
  if (state === "missing") return warning("pi-launcher-missing: Upgrade this box to install the roaming Pi launcher at ~/bin/pi.");
  if (state === "unmanaged") return warning("pi-launcher-unmanaged: Spider does not manage ~/bin/pi or its directory. The installer leaves it alone.");
  if (loginShell) {
    const shell = process.env.SHELL || "/bin/sh";
    const result = launcherSpawn(shell, ["-l", "-c", "printf '\\nSPIDER_LOGIN_PATH\\0%s\\0%s\\0' \"$HOME\" \"$PATH\""],
      { cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 });
    const marker = "\nSPIDER_LOGIN_PATH\0", index = result.stdout?.lastIndexOf(marker) ?? -1;
    const values = index >= 0 ? result.stdout.slice(index + marker.length).split("\0") : [];
    if (result.status !== 0 || values[0] !== home || values.length !== 3 || values[2] !== "") {
      return [{ severity: "info", reason: "pi-launcher-path-unavailable: Cannot check the login PATH remotely. Run spider roam doctor in a box terminal.", repairCommand: null }];
    }
    path = values[1];
  }
  for (const entry of path?.split(launcherPath.delimiter) ?? []) {
    const candidate = launcherPath.resolve(entry, "pi");
    try {
      if (!launcherFs.statSync(candidate).isFile()) continue;
      launcherFs.accessSync(candidate, launcherFs.constants.X_OK);
      if (launcherFs.realpathSync(candidate) === file) return [];
      break;
    } catch { /* Try the next PATH entry. */ }
  }
  return warning("pi-launcher-path: pi on PATH does not resolve to the roaming launcher at ~/bin/pi. Check that ~/bin comes first and its launcher is executable.");
}
